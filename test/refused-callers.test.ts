import { expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { ConvexError } from "convex/values";
import { Effect, Result } from "effect";
import type { Id } from "../convex/_generated/dataModel";
import { api, internal } from "../convex/_generated/api";
import { SHARED_PIPELINE_WORKFLOW_REF, authorizeSharedPipelineCiJob } from "../convex/model/connectorPermissions";
import { authorizePipelineCiIdentity } from "../convex/model/pipelineCaller";
import { SERVER_DEPLOYING_RESOURCES } from "../convex/model/requiredResources";
import { SESSION_ADMIN_REQUIRED } from "../convex/model/sessionAdmins";
import { sha256Hex } from "../convex/model/tokens";
import schema from "../convex/schema";

/** Who each function refuses, for the checks whose loss no other test would notice. */

const modules = {
  "../convex/_generated/api.js": () => import("../convex/_generated/api.js"),
  "../convex/linkedDevices.ts": () => import("../convex/linkedDevices"),
  "../convex/organizations.ts": () => import("../convex/organizations"),
  "../convex/pipelineSessions.ts": () => import("../convex/pipelineSessions"),
};

async function twoAccounts() {
  const t = convexTest(schema, modules);
  const now = Date.now();
  const ids = await t.run(async ({ db }) => {
    const owner = await db.insert("accounts", { username: "owner", webAuthnUserId: "owner", createdAt: now });
    const other = await db.insert("accounts", { username: "other", webAuthnUserId: "other", createdAt: now });
    const deviceOf = (accountId: Id<"accounts">, sessionAdmin: boolean) =>
      db.insert("linkedDevices", { accountId, kind: "phone", trusted: false, firstSeenAt: now, secretHash: accountId + sessionAdmin, sessionAdmin });
    return { owner, other, admin: await deviceOf(owner, true), plain: await deviceOf(owner, false), othersAdmin: await deviceOf(other, true) };
  });
  const signIn = async (accountId: Id<"accounts">, device: { readonly deviceId: Id<"linkedDevices"> } | Record<string, never>) => {
    const sessionToken = crypto.randomUUID();
    const tokenHash = await sha256Hex(sessionToken);
    await t.run(({ db }) => db.insert("sessions", { accountId, ...device, tokenHash, origin: "browser", createdAt: now, expiresAt: now + 60_000 }));
    return sessionToken;
  };
  return { t, now, signIn, ...ids };
}

async function refusal(call: Promise<unknown>): Promise<unknown> {
  const answer = await call.catch((cause: unknown) => cause);
  if (!(answer instanceof ConvexError)) throw new Error("the call wasn't refused");
  return answer.data;
}

test("a session on another account's admin device, and one on no device, may not sign another device out", async () => {
  const { t, signIn, owner, plain, othersAdmin } = await twoAccounts();
  for (const sessionToken of [await signIn(owner, { deviceId: othersAdmin }), await signIn(owner, {})]) {
    expect(await refusal(t.mutation(api.linkedDevices.signOut, { sessionToken, deviceId: plain }))).toBe(SESSION_ADMIN_REQUIRED);
  }
  const devices = await t.run(({ db }) => db.query("linkedDevices").withIndex("by_creation_time").take(256));
  expect(devices.filter((device) => "signedOutAt" in device)).toEqual([]);
});

test("a pipeline signs in only with GitHub's token, and only a deploy job's", async () => {
  const { t } = await twoAccounts();
  expect(await t.action(api.pipelineSessions.signIn, {})).toEqual({
    status: "refused",
    reason: "the call carries no GitHub Actions ID token for https://api.jive.sh",
  });
  expect(await t.withIdentity({ issuer: "https://token.actions.githubusercontent.com" }).action(api.pipelineSessions.signIn, {})).toMatchObject({
    status: "refused",
  });
  expect(await t.run(({ db }) => db.query("pipelineSessions").withIndex("by_creation_time").take(256))).toEqual([]);
});

test("signing a device out deletes its approval registration, so its push token is free again", async () => {
  const { t, now, signIn, owner, admin } = await twoAccounts();
  await t.run(({ db }) =>
    db.insert("approvalDevices", { accountId: owner, deviceId: admin, expoPushToken: "ExponentPushToken[one]", label: "Phone", createdAt: now }),
  );
  await t.mutation(api.linkedDevices.signOut, { sessionToken: await signIn(owner, { deviceId: admin }), deviceId: admin });
  expect(await t.run(({ db }) => db.query("approvalDevices").withIndex("by_creation_time").take(256))).toEqual([]);
});

test("a member who owns no organization is no owner, whatever organization they belong to", async () => {
  const { t, signIn, owner, other } = await twoAccounts();
  await t.run(async ({ db }) => {
    const organizationId = await db.insert("organizations", {
      name: "acme",
      seeded: true,
      convexServer: { hosting: "managed", url: "https://acme.convex.cloud", team: 1 },
    });
    await db.insert("organizationMemberships", { organizationId, accountId: owner, role: "owner" });
    await db.insert("organizationMemberships", { organizationId, accountId: other, role: "member" });
  });
  const serversOf = async (accountId: Id<"accounts">) =>
    await t.query(internal.organizations.ownedManagedServers, { sessionToken: await signIn(accountId, {}), team: 1 });
  expect(await serversOf(owner)).toEqual({ status: "owner", managed: [{ name: "acme", url: "https://acme.convex.cloud" }] });
  expect(await serversOf(other)).toEqual({ status: "ownsNone" });
});

test("an organization whose recorded owner's account was deleted gets no membership from a deploy", async () => {
  const { t, other } = await twoAccounts();
  await t.run(async ({ db }) => {
    await db.insert("organizations", { name: "left", seeded: true, ownerAccountId: other });
    await db.delete(other);
  });
  await t.mutation(internal.organizations.initializeMemberships, {});
  expect(await t.run(({ db }) => db.query("organizationMemberships").withIndex("by_creation_time").take(256))).toEqual([]);
});

test("a repository chosen as required manages no environment for an organization bound to another GitHub account", async () => {
  const { t } = await twoAccounts();
  const ids = await t.run(async ({ db }) => {
    const organizationId = await db.insert("organizations", { name: "acme", seeded: true, githubOwner: { id: "1", login: "acme" } });
    const codeRepositoryId = await db.insert("codeRepositories", {
      organizationId,
      repositoryId: "10",
      repositoryOwnerId: "2",
      owner: "someone",
      name: "infra",
    });
    await db.patch(organizationId, { convexServer: { hosting: "managed", url: "https://acme.convex.cloud", team: 1, codeRepositoryId } });
    for (const name of SERVER_DEPLOYING_RESOURCES)
      await db.insert("organizationRequiredResources", { organizationId, name, provider: "git-host", type: "repository", codeRepositoryId });
    return { organizationId, codeRepositoryId };
  });
  expect(await t.query(internal.organizations.deployTarget, ids)).toMatchObject({ status: "allowed", mayManageEnvironment: false });
  await t.run(({ db }) => db.patch(ids.organizationId, { githubOwner: { id: "2", login: "someone" } }));
  expect(await t.query(internal.organizations.deployTarget, ids)).toMatchObject({ status: "allowed", mayManageEnvironment: true });
});

/** Both steps refuse such an event, so each is asked alone: together, one could lose its check unnoticed. */
test("the claims and the permission each refuse a run a CI job may not come from", () => {
  const claims = {
    issuer: "https://token.actions.githubusercontent.com",
    subject: "build",
    repository_id: "a",
    repository_owner_id: "owner",
    repository: "acme/site",
    workflow_ref: "acme/site/.github/workflows/pipeline.yml@refs/heads/main",
    job_workflow_ref: SHARED_PIPELINE_WORKFLOW_REF,
    ref: "refs/heads/main",
    runner_environment: "github-hosted",
    ref_protected: "true",
  };
  // The type names no such event, so the job is read from JSON, as a claim is.
  const jobFrom = (eventName: string) =>
    JSON.parse(JSON.stringify({ ref: claims.ref, refProtected: true, eventName, jobWorkflowRef: SHARED_PIPELINE_WORKFLOW_REF }));
  for (const { event, allowed } of [
    { event: "push", allowed: true },
    { event: "schedule", allowed: false },
    { event: "pull_request_target", allowed: false },
  ]) {
    expect(Result.isSuccess(Effect.runSync(Effect.result(authorizePipelineCiIdentity({ ...claims, event_name: event })))), event).toBe(allowed);
    expect(Result.isSuccess(Effect.runSync(Effect.result(authorizeSharedPipelineCiJob(jobFrom(event))))), event).toBe(allowed);
  }
});
