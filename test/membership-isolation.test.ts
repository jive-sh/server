import { expect, spyOn, test } from "bun:test";
import { convexTest } from "convex-test";
import { makeFunctionReference } from "convex/server";
import { api, internal } from "../convex/_generated/api";
import schema from "../convex/schema";
import { sha256Hex } from "../convex/model/tokens";
import { set } from "../convex/organizationMemberships";
import { RESOURCE_KINDS } from "../convex/model/resourceKinds";
import { SHARED_PIPELINE_WORKFLOW_REF } from "../convex/model/connectorPermissions";
import { REGISTERED_OWNER_USERNAME } from "../convex/model/organizationOwner";

const modules = {
  "../convex/_generated/api.js": () => import("../convex/_generated/api.js"),
  "../convex/organizations.ts": () => import("../convex/organizations"),
  "../convex/organizationMemberships.ts": () => import("../convex/organizationMemberships"),
  "../convex/npmSessions.ts": () => import("../convex/npmSessions"),
  "../convex/provision.ts": () => import("../convex/provision"),
  "../convex/pipelineSessions.ts": () => import("../convex/pipelineSessions"),
  "../convex/signingPasskey.ts": () => import("../convex/signingPasskey"),
  "../convex/organizationBuildPlan.ts": () => import("../convex/organizationBuildPlan"),
};

async function fixture() {
  const t = convexTest(schema, modules);
  const token = "owner-session";
  const otherToken = "other-session";
  const [ownerHash, otherHash] = await Promise.all([sha256Hex(token), sha256Hex(otherToken)]);
  const ids = await t.run(async ctx => {
    const owner = await ctx.db.insert("accounts", { username: "owner", webAuthnUserId: "owner", createdAt: Date.now() });
    const other = await ctx.db.insert("accounts", { username: "other", webAuthnUserId: "other", createdAt: Date.now() });
    for (const pair of [{ accountId: owner, tokenHash: ownerHash }, { accountId: other, tokenHash: otherHash }]) {
      await ctx.db.insert("sessions", { ...pair, origin: "browser", createdAt: Date.now(), expiresAt: Date.now() + 60_000 });
    }
    const a = await ctx.db.insert("organizations", { name: "org-a", ownerAccountId: owner, seeded: true, convexServer: { hosting: "selfHosted", url: "https://a.example" } });
    const b = await ctx.db.insert("organizations", { name: "org-b", ownerAccountId: owner, seeded: true, convexServer: { hosting: "selfHosted", url: "https://b.example" } });
    await ctx.db.insert("codeRepositories", { organizationId: a, repositoryId: "a", repositoryOwnerId: "owner", owner: "repo-owner", name: "a" });
    return { owner, other, a, b };
  });
  await t.mutation(internal.organizations.initializeMemberships, {});
  return { t, token, otherToken, ...ids };
}

test("new/no-membership and unauthenticated accounts see no organization data", async () => {
  const { t, token, otherToken } = await fixture();
  await expect(t.query(api.organizations.list, { sessionToken: "unknown" })).rejects.toThrow("no live session");
  expect(await t.query(api.organizations.list, { sessionToken: otherToken })).toEqual([]);
  await expect(t.action(api.organizations.usage, { sessionToken: otherToken })).rejects.toThrow();
  for (const name of ["org-a", "missing"]) {
    expect(await t.query(api.organizations.convexServerUrl, { name })).toBeNull();
    expect(await t.query(api.organizations.convexServerUrl, { name, sessionToken: otherToken })).toBeNull();
  }
  expect((await t.query(api.organizations.list, { sessionToken: token })).map(org => org.name)).toEqual(["org-a", "org-b"]);
});

test("legacy owner gets explicit memberships and nested repositories; migration is idempotent", async () => {
  const { t, token, owner, a } = await fixture();
  await t.mutation(internal.organizations.initializeMemberships, {});
  expect(await t.query(api.organizations.list, { sessionToken: token })).toContainEqual({ name: "org-a", codeRepositories: [{ owner: "repo-owner", name: "a" }], convexServer: { hosting: "selfHosted", url: "https://a.example" } });
  expect(await t.query(api.organizations.convexServerUrl, { name: "org-a", sessionToken: token })).toBe("https://a.example");
  expect(await t.run(ctx => ctx.db.query("organizationMemberships").withIndex("by_organization_and_account", q => q.eq("organizationId", a).eq("accountId", owner)).collect())).toHaveLength(1);
});

test("production's shape migrates: the owner recorded on jive-sh and open-empires sees both, an account with no membership sees neither, and an organization no one owns is seen by no one", async () => {
  const t = convexTest(schema, modules);
  const token = "registered-owner-session";
  const otherToken = "new-account-session";
  const ids = await t.run(async ctx => {
    const owner = await ctx.db.insert("accounts", { username: REGISTERED_OWNER_USERNAME, webAuthnUserId: "owner", createdAt: Date.now() });
    const other = await ctx.db.insert("accounts", { username: "new-account", webAuthnUserId: "new", createdAt: Date.now() });
    for (const pair of [{ accountId: owner, tokenHash: await sha256Hex(token) }, { accountId: other, tokenHash: await sha256Hex(otherToken) }]) {
      await ctx.db.insert("sessions", { ...pair, origin: "browser", createdAt: Date.now(), expiresAt: Date.now() + 60_000 });
    }
    const managed = (name: string) => ({ hosting: "managed" as const, url: `https://${name}.convex.cloud`, team: 551884 });
    for (const name of ["jive-sh", "open-empires"]) await ctx.db.insert("organizations", { name, ownerAccountId: owner, seeded: true, convexServer: managed(name) });
    await ctx.db.insert("organizations", { name: "ownerless", seeded: true, convexServer: managed("ownerless") });
    return { owner, other };
  });
  await t.mutation(internal.organizations.initializeMemberships, {});
  expect((await t.query(api.organizations.list, { sessionToken: token })).map(({ name }) => name)).toEqual(["jive-sh", "open-empires"]);
  expect(await t.query(api.organizations.list, { sessionToken: otherToken })).toEqual([]);
  for (const name of ["jive-sh", "open-empires", "ownerless"]) {
    expect(await t.query(api.organizations.convexServerUrl, { name, sessionToken: otherToken })).toBeNull();
    expect(await t.query(api.organizations.convexServerUrl, { name })).toBeNull();
  }
  expect(await t.query(api.organizations.convexServerUrl, { name: "ownerless", sessionToken: token })).toBeNull();
  expect(await t.run(ctx => ctx.db.query("organizationMemberships").withIndex("by_account", q => q.eq("accountId", ids.other)).collect())).toEqual([]);
  expect(await t.query(internal.organizations.membershipCounts, {})).toEqual({ organizations: 3, withoutOwner: 1, registeredWithOwner: 2 });
});

test("a registered organization with no recorded owner gets its owner, and the membership, from the deploy; a name that isn't registered never does", async () => {
  const t = convexTest(schema, modules);
  const token = "registered-owner-session";
  const ids = await t.run(async ctx => {
    const owner = await ctx.db.insert("accounts", { username: REGISTERED_OWNER_USERNAME, webAuthnUserId: "owner", createdAt: Date.now() });
    await ctx.db.insert("sessions", { accountId: owner, tokenHash: await sha256Hex(token), origin: "browser", createdAt: Date.now(), expiresAt: Date.now() + 60_000 });
    for (const name of ["jive-sh", "not-registered"]) await ctx.db.insert("organizations", { name, seeded: true });
    return { owner };
  });
  await t.mutation(internal.organizations.initializeMemberships, {});
  expect(await t.query(internal.organizations.membershipCounts, {})).toEqual({ organizations: 2, withoutOwner: 2, registeredWithOwner: 0 });
  expect(await t.mutation(internal.organizations.recordRegisteredOwner, { organizationName: "jive-sh" })).toBe(true);
  expect((await t.query(api.organizations.list, { sessionToken: token })).map(({ name }) => name)).toEqual(["jive-sh"]);
  expect(await t.query(internal.organizations.membershipCounts, {})).toEqual({ organizations: 2, withoutOwner: 1, registeredWithOwner: 1 });
  await expect(t.mutation(internal.organizations.recordRegisteredOwner, { organizationName: "not-registered" })).rejects.toThrow("not a registered organization");
  expect(await t.run(ctx => ctx.db.query("organizationMemberships").withIndex("by_account", q => q.eq("accountId", ids.owner)).collect())).toHaveLength(1);
});

test("owner promotion and transfer use membership, without a legacy-owner requirement or bypass", async () => {
  const { t, otherToken, other, owner, a } = await fixture();
  await t.mutation(internal.organizationMemberships.set, { organizationId: a, accountId: other, role: "owner" });
  await t.mutation(internal.organizationMemberships.set, { organizationId: a, accountId: owner, role: null });
  const repository = await t.run(ctx => ctx.db.query("codeRepositories").withIndex("by_organization", q => q.eq("organizationId", a)).unique());
  const target = { organizationId: a, codeRepositoryId: repository!._id };
  expect((await t.query(internal.organizations.deployTarget, { ...target, askedByAccountId: other })).status).toBe("allowed");
  expect((await t.query(internal.organizations.deployTarget, { ...target, askedByAccountId: owner })).status).toBe("refused");
  expect(await t.query(api.organizations.convexServerUrl, { name: "org-a", sessionToken: otherToken })).toBe("https://a.example");
});

test("new organization insertion creates its owner's membership in the same transaction", async () => {
  const { t, other, otherToken } = await fixture();
  const created = await t.mutation(internal.organizations.insert, { name: "new-org", createdByAccountId: other, convexServer: { hosting: "selfHosted", url: "https://new.example" } });
  expect((await t.query(api.organizations.list, { sessionToken: otherToken })).map(org => org.name)).toEqual(["new-org"]);
  expect(await t.run(async ctx => (await ctx.db.get(created))?.membershipsInitialized)).toBe(true);
});

test("membership in A permits A, never B or owner-only nested npm/signing/provisioning", async () => {
  const { t, otherToken, other, a } = await fixture();
  await t.mutation(internal.organizationMemberships.set, { organizationId: a, accountId: other, role: "member" });
  expect((await t.query(api.organizations.list, { sessionToken: otherToken })).map(org => org.name)).toEqual(["org-a"]);
  expect(await t.query(api.organizations.convexServerUrl, { name: "org-a", sessionToken: otherToken })).toBe("https://a.example");
  expect(await t.query(api.organizations.convexServerUrl, { name: "org-b", sessionToken: otherToken })).toBeNull();
  const repository = { sessionToken: otherToken, repositoryOwner: "repo-owner", repositoryName: "a" };
  await expect(t.query(api.npmSessions.status, repository)).rejects.toThrow();
  await expect(t.action(api.signingPasskey.ensure, repository)).rejects.toThrow();
  await expect(t.action(api.npmSessions.markPasskeyRegistered, repository)).rejects.toThrow();
  await expect(t.action(api.signingPasskey.sign, { ...repository, challenge: "AA==" })).rejects.toThrow();
  const result = await t.action(api.provision.default, { sessionToken: otherToken, kind: "convex-deployment", instance: { name: "org-a" }, pipeline: { repository: { owner: "repo-owner", name: "a" } } });
  expect(result.status).toBe("refused");
});

test("revocation immediately removes direct/nested/list access without legacy-owner bypass or migration resurrection", async () => {
  const { t, token, owner, a } = await fixture();
  await t.mutation(internal.organizationMemberships.set, { organizationId: a, accountId: owner, role: null });
  await t.mutation(internal.organizations.initializeMemberships, {});
  expect((await t.query(api.organizations.list, { sessionToken: token })).map(org => org.name)).toEqual(["org-b"]);
  expect(await t.query(api.organizations.convexServerUrl, { name: "org-a", sessionToken: token })).toBeNull();
  await expect(t.query(api.npmSessions.status, { sessionToken: token, repositoryOwner: "repo-owner", repositoryName: "a" })).rejects.toThrow();
  expect(await t.run(async ctx => (await ctx.db.get(a))?.ownerAccountId)).toBe(owner);
});

test("a revoked or expired session cannot use a still-current membership", async () => {
  const { t, token } = await fixture();
  await t.run(async ctx => {
    for (const session of await ctx.db.query("sessions").collect()) await ctx.db.patch(session._id, { revokedAt: Date.now() });
  });
  await expect(t.query(api.organizations.list, { sessionToken: token })).rejects.toThrow("no live session");
  expect(await t.query(api.organizations.convexServerUrl, { name: "org-a", sessionToken: token })).toBeNull();
  await t.run(async ctx => {
    for (const session of await ctx.db.query("sessions").collect()) await ctx.db.patch(session._id, { revokedAt: undefined, expiresAt: 0 });
  });
  await expect(t.query(api.organizations.list, { sessionToken: token })).rejects.toThrow("no live session");
});

test("membership administration and direct-id server lookups remain internal", async () => {
  const organizations = await import("../convex/organizations");
  expect(set.isInternal).toBe(true);
  expect(organizations.convexServerOf.isInternal).toBe(true);
  expect(organizations.deployTarget.isInternal).toBe(true);
  expect(organizations.recordConvexServer.isInternal).toBe(true);
});

test("revocation during external usage read withholds the answer", async () => {
  const { t, token, owner, a } = await fixture();
  await t.run(ctx => ctx.db.patch(a, { convexServer: { hosting: "managed", url: "https://a.example", team: 551884 } }));
  const oldFetch = globalThis.fetch;
  const oldTeam = process.env.CONVEX_TEAM_ID;
  const oldToken = process.env.CONVEX_TEAM_ACCESS_TOKEN;
  process.env.CONVEX_TEAM_ID = "551884";
  process.env.CONVEX_TEAM_ACCESS_TOKEN = "test-only";
  let reached!: () => void;
  let release!: () => void;
  const requested = new Promise<void>(resolve => { reached = resolve; });
  const released = new Promise<void>(resolve => { release = resolve; });
  globalThis.fetch = Object.assign(async () => {
    reached();
    await released;
    return Response.json({ seedStatus: "complete", metrics: { calls: { unit: "calls", usage: { current_month: 99 } } } });
  }, { preconnect: oldFetch.preconnect });
  try {
    const pending = t.action(api.organizations.usage, { sessionToken: token });
    await requested;
    await t.mutation(internal.organizationMemberships.set, { organizationId: a, accountId: owner, role: null });
    release();
    expect(await pending).toEqual([]);
  } finally {
    release();
    globalThis.fetch = oldFetch;
    if (oldTeam === undefined) delete process.env.CONVEX_TEAM_ID; else process.env.CONVEX_TEAM_ID = oldTeam;
    if (oldToken === undefined) delete process.env.CONVEX_TEAM_ACCESS_TOKEN; else process.env.CONVEX_TEAM_ACCESS_TOKEN = oldToken;
  }
});

test("revocation during person provisioning withholds returned credentials", async () => {
  const { t, token, owner, a } = await fixture();
  const implementation = RESOURCE_KINDS.find(kind => kind.kind === "convex-deployment")!.implementations[0]!;
  await t.run(ctx => ctx.db.insert("resourceImplementations", { organizationId: a, kind: "convex-deployment", implementation: implementation.packageName }));
  let reached!: () => void;
  let release!: () => void;
  const requested = new Promise<void>(resolve => { reached = resolve; });
  const released = new Promise<void>(resolve => { release = resolve; });
  const provider = spyOn(implementation, "ensureInstance").mockImplementation(async () => {
    reached();
    await released;
    return { status: "ready", instanceId: a, instance: { name: "org-a" }, outputs: { deployKey: "must-not-escape" } };
  });
  try {
    const pending = t.action(api.provision.default, { sessionToken: token, kind: "convex-deployment", instance: { name: "org-a" }, pipeline: { repository: { owner: "repo-owner", name: "a" } } });
    await requested;
    await t.mutation(internal.organizationMemberships.set, { organizationId: a, accountId: owner, role: null });
    release();
    const result = await pending;
    expect(result.status).toBe("refused");
    expect(JSON.stringify(result)).not.toContain("must-not-escape");
  } finally { release(); provider.mockRestore(); }
});

test("CI query is scoped to immutable registered repository identity and its own name, and writes no state", async () => {
  const { t } = await fixture();
  const query = makeFunctionReference<"query", { name: string }, string | null>("organizationBuildPlan:authenticatedUrl");
  const identity = { issuer: "https://token.actions.githubusercontent.com", subject: "build", repository_id: "a", repository_owner_id: "owner", repository: "repo-owner/a", workflow_ref: "repo-owner/a/.github/workflows/pipeline.yml@refs/heads/main", job_workflow_ref: SHARED_PIPELINE_WORKFLOW_REF, ref: "refs/heads/main", event_name: "push", runner_environment: "github-hosted", ref_protected: "false" };
  const state = () => t.run(async ctx => ({ organizations: await ctx.db.query("organizations").collect(), repositories: await ctx.db.query("codeRepositories").collect(), sessions: await ctx.db.query("pipelineSessions").collect() }));
  const before = await state();
  expect(await t.query(query, { name: "org-a" })).toBeNull();
  expect(await t.withIdentity(identity).query(query, { name: "org-a" })).toBe("https://a.example");
  expect(await t.withIdentity({ ...identity, event_name: "workflow_dispatch" }).query(query, { name: "org-a" })).toBe("https://a.example");
  expect(await t.withIdentity(identity).query(query, { name: "org-b" })).toBeNull();
  for (const changed of [{ repository_id: "foreign" }, { repository_owner_id: "foreign" }, { issuer: "https://foreign.example" }, { job_workflow_ref: "foreign" }, { ref: "refs/heads/other" }, { event_name: "pull_request" }, { runner_environment: "self-hosted" }]) {
    expect(await t.withIdentity({ ...identity, ...changed }).query(query, { name: "org-a" })).toBeNull();
  }
  expect(await state()).toEqual(before);
});
