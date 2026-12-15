import { expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { ConvexError } from "convex/values";
import { api } from "../convex/_generated/api";
import { NOT_SIGNED_IN } from "../convex/model/sessions";
import { sha256Hex } from "../convex/model/tokens";
import schema from "../convex/schema";

const emptyIdentity = { gitUsername: null, gitEmail: null };
const retained = { gitUsername: "Previous Author", gitEmail: "previous@example.org" };
const owner = { sessionToken: "owner-session" };
const other = { sessionToken: "other-session" };
const modules = {
  "../convex/_generated/api.js": () => import("../convex/_generated/api.js"),
  "../convex/accounts.ts": () => import("../convex/accounts"),
  "../convex/organizationMemberships.ts": () => import("../convex/organizationMemberships"),
  "../convex/signInRequests.ts": () => import("../convex/signInRequests"),
};

async function fixture() {
  const t = convexTest(schema, modules);
  const priorExpiry = Date.now() + 60_000;
  const ids = await t.run(async ({ db }) => {
    const organizationId = await db.insert("organizations", { name: "acme", seeded: true, membershipsInitialized: true });
    const ownerId = await db.insert("accounts", { username: "owner", chosenUsername: "jive-owner", webAuthnUserId: "owner", createdAt: Date.now() });
    const otherId = await db.insert("accounts", { username: "other", webAuthnUserId: "other", createdAt: Date.now() });
    const ownerSession = await db.insert("sessions", {
      accountId: ownerId, tokenHash: await sha256Hex(owner.sessionToken), origin: "signInRequest", createdAt: Date.now(), expiresAt: priorExpiry,
    });
    await db.insert("sessions", {
      accountId: otherId, tokenHash: await sha256Hex(other.sessionToken), origin: "browser", createdAt: Date.now(), expiresAt: priorExpiry,
    });
    await db.insert("organizationMemberships", { organizationId, accountId: ownerId, role: "owner" });
    await db.insert("organizationMemberships", { organizationId, accountId: otherId, role: "member" });
    const requestId = await db.insert("signInRequests", {
      forAccountId: ownerId, claimSecretHash: "claim-hash", expiresAt: priorExpiry, previousSignInAt: 123,
    });
    return { ownerId, otherId, ownerSession, requestId, organizationId };
  });
  const snapshot = () => t.run(async ({ db }) => ({
    accounts: await db.query("accounts").collect(),
    sessions: await db.query("sessions").collect(),
  }));
  return { t, ...ids, priorExpiry, snapshot };
}

async function failure(call: Promise<unknown>) {
  try {
    await call;
  } catch (error) {
    if (error instanceof ConvexError) return error.data;
    throw error;
  }
  throw new Error("Expected the call to fail");
}

test("old clients always see an unset identity, and stored fields stay private", async () => {
  const { t, ownerId, otherId, requestId, priorExpiry, snapshot } = await fixture();
  const orgList = () => t.query(api.organizationMemberships.list, { ...other, name: "acme" });
  const describe = () => t.query(api.signInRequests.describe, { requestId });
  const beforeOrg = await orgList();
  const beforeRequest = await describe();
  expect(beforeRequest?.status).toBe("pending");
  expect(await t.query(api.accounts.gitIdentity, other)).toEqual(emptyIdentity);
  await t.run(({ db }) => db.patch(ownerId, { gitEmail: retained.gitEmail }));
  expect(await t.query(api.accounts.gitIdentity, owner)).toEqual(emptyIdentity);
  await t.run(({ db }) => db.patch(ownerId, { gitUsername: retained.gitUsername }));
  await t.run(({ db }) => db.patch(otherId, { gitUsername: "Other Author" }));
  const before = await snapshot();
  expect(await t.query(api.accounts.gitIdentity, owner)).toEqual(emptyIdentity);
  expect(await t.query(api.accounts.gitIdentity, other)).toEqual(emptyIdentity);
  expect(await t.query(api.accounts.me, owner)).toEqual({
    username: "jive-owner", createdAt: expect.any(Number), sessionExpiresAt: priorExpiry, passkeys: [],
  });
  expect(await t.query(api.accounts.preferences, owner)).toEqual({});
  expect(await orgList()).toEqual(beforeOrg);
  expect(await describe()).toEqual(beforeRequest);
  expect(await snapshot()).toEqual(before);
});

test("legacy saves and clears leave both accounts and session expiries unchanged", async () => {
  const { t, ownerId, snapshot } = await fixture();
  await t.run(({ db }) => db.patch(ownerId, retained));
  const before = await snapshot();
  for (const changes of [
    {}, { gitUsername: "New Author" }, { gitEmail: "new@example.org" },
    { gitUsername: "New Author", gitEmail: "new@example.org" },
    { gitUsername: null }, { gitEmail: null }, { gitUsername: " ", gitEmail: "" }, { gitEmail: "invalid" },
  ]) {
    for (const account of [owner, other]) {
      expect(await failure(t.mutation(api.accounts.setGitIdentity, { ...account, ...changes })))
        .toBe("Update Jive. Git commit identity now comes from the repository's selected Git host connection.");
    }
  }
  expect(await snapshot()).toEqual(before);
});

test("renaming an account and saving preferences leave the retired fields untouched", async () => {
  const { t, ownerId } = await fixture();
  await t.run(({ db }) => db.patch(ownerId, retained));
  expect(await t.mutation(api.accounts.setUsername, { ...owner, username: "New-Name" })).toEqual({ username: "new-name" });
  expect(await t.mutation(api.accounts.setPreferences, { ...owner, tabStyle: "boxed" })).toEqual({ tabStyle: "boxed" });
  expect(await t.run(({ db }) => db.get(ownerId))).toMatchObject({ ...retained, chosenUsername: "new-name", preferences: { tabStyle: "boxed" } });
  expect(await t.query(api.accounts.gitIdentity, owner)).toEqual(emptyIdentity);
});

test("both compatibility calls require a current personal session and an existing account", async () => {
  const { t, ownerId, ownerSession, organizationId } = await fixture();
  const refused = async (sessionToken: string) => {
    expect(await failure(t.query(api.accounts.gitIdentity, { sessionToken }))).toBe(NOT_SIGNED_IN);
    expect(await failure(t.mutation(api.accounts.setGitIdentity, { sessionToken, gitEmail: "invalid" }))).toBe(NOT_SIGNED_IN);
  };
  const pipeline = crypto.randomUUID();
  await t.run(async ({ db }) => {
    const repository = { owner: "acme", name: "site" };
    const codeRepositoryId = await db.insert("codeRepositories", { organizationId, ...repository, repositoryId: "102", repositoryOwnerId: "51" });
    await db.insert("pipelineSessions", {
      codeRepositoryId, tokenHash: await sha256Hex(pipeline), createdAt: Date.now(), expiresAt: Date.now() + 60_000,
      repository, environment: "latest", workflowFile: "pipeline.yml",
      job: { ref: "refs/heads/main", refProtected: true, eventName: "push", jobWorkflowRef: "pipeline" },
    });
  });
  await refused(pipeline);
  await refused("unknown");
  expect(await t.query(api.accounts.gitIdentity, owner)).toEqual(emptyIdentity);
  await t.run(({ db }) => db.patch(ownerSession, { revokedAt: Date.now() }));
  await refused(owner.sessionToken);
  await t.run(({ db }) => db.patch(ownerSession, { revokedAt: undefined, expiresAt: 0 }));
  await refused(owner.sessionToken);
  await t.run(async ({ db }) => {
    await db.patch(ownerSession, { expiresAt: Date.now() + 60_000 });
    await db.delete(ownerId);
  });
  await refused(owner.sessionToken);
});
