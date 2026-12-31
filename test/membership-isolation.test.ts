import { expect, spyOn, test } from "bun:test";
import { convexTest } from "convex-test";
import { api, internal } from "../convex/_generated/api";
import schema from "../convex/schema";
import { sha256Hex } from "../convex/model/tokens";
import { set } from "../convex/organizationMemberships";
import { RESOURCE_KINDS } from "../convex/model/resourceKinds";
import { SHARED_PIPELINE_WORKFLOW_REF } from "../convex/model/connectorPermissions";
import { Array as Arr, Option, Schema, Struct } from "effect";
import { answerRequests, emptyResponse, encodeRole, firstOf, lastOf, maybe, present, rememberVariables } from "./support/calls";
import { optionalField } from "../convex/model/optionalField";

const modules = {
  "../convex/_generated/api.js": () => import("../convex/_generated/api.js"),
  "../convex/organizations.ts": () => import("../convex/organizations"),
  "../convex/organizationMemberships.ts": () => import("../convex/organizationMemberships"),
  "../convex/npmSessions.ts": () => import("../convex/npmSessions"),
  "../convex/provision.ts": () => import("../convex/provision"),
  "../convex/pipelineSessions.ts": () => import("../convex/pipelineSessions"),
  "../convex/organizationBuildPlan.ts": () => import("../convex/organizationBuildPlan"),
};

async function fixture() {
  const t = convexTest(schema, modules);
  const token = "owner-session";
  const otherToken = "other-session";
  const [ownerHash, otherHash] = await Promise.all([sha256Hex(token), sha256Hex(otherToken)]);
  const ids = await t.run(async (ctx) => {
    const owner = await ctx.db.insert("accounts", { username: "owner", webAuthnUserId: "owner", createdAt: Date.now() });
    const other = await ctx.db.insert("accounts", { username: "other", webAuthnUserId: "other", createdAt: Date.now() });
    for (const pair of [
      { accountId: owner, tokenHash: ownerHash },
      { accountId: other, tokenHash: otherHash },
    ]) {
      await ctx.db.insert("sessions", { ...pair, origin: "browser", createdAt: Date.now(), expiresAt: Date.now() + 60_000 });
    }
    const a = await ctx.db.insert("organizations", {
      name: "org-a",
      ownerAccountId: owner,
      seeded: true,
      convexServer: { hosting: "selfHosted", url: "https://a.example" },
    });
    const b = await ctx.db.insert("organizations", {
      name: "org-b",
      ownerAccountId: owner,
      seeded: true,
      convexServer: { hosting: "selfHosted", url: "https://b.example" },
    });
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
    expect(await maybe(t.query(api.organizations.convexServerUrl, { name }))).toEqual(Option.none());
    expect(await maybe(t.query(api.organizations.convexServerUrl, { name, sessionToken: otherToken }))).toEqual(Option.none());
  }
  expect((await t.query(api.organizations.list, { sessionToken: token })).map((org) => org.name)).toEqual(["org-a", "org-b"]);
});

test("legacy owner gets explicit memberships and nested repositories; migration is idempotent", async () => {
  const { t, token, owner, a } = await fixture();
  await t.mutation(internal.organizations.initializeMemberships, {});
  expect(await t.query(api.organizations.list, { sessionToken: token })).toContainEqual({
    name: "org-a",
    codeRepositories: [{ owner: "repo-owner", name: "a" }],
    convexServer: { hosting: "selfHosted", url: "https://a.example" },
    awaitingFirstDeploy: false,
  });
  expect(await present(t.query(api.organizations.convexServerUrl, { name: "org-a", sessionToken: token }))).toBe("https://a.example");
  expect(
    await t.run((ctx) =>
      ctx.db
        .query("organizationMemberships")
        .withIndex("by_organization_and_account", (q) => q.eq("organizationId", a).eq("accountId", owner))
        .take(256),
    ),
  ).toHaveLength(1);
});

test("production's shape migrates: the owner recorded on jive-sh and open-empires sees both, an account with no membership sees neither, and an organization no one owns is seen by no one", async () => {
  const t = convexTest(schema, modules);
  const token = "registered-owner-session";
  const otherToken = "new-account-session";
  const ids = await t.run(async (ctx) => {
    const owner = await ctx.db.insert("accounts", { username: "registered-owner", webAuthnUserId: "owner", createdAt: Date.now(), platformRole: "admin" });
    const other = await ctx.db.insert("accounts", { username: "new-account", webAuthnUserId: "new", createdAt: Date.now() });
    for (const pair of [
      { accountId: owner, tokenHash: await sha256Hex(token) },
      { accountId: other, tokenHash: await sha256Hex(otherToken) },
    ]) {
      await ctx.db.insert("sessions", { ...pair, origin: "browser", createdAt: Date.now(), expiresAt: Date.now() + 60_000 });
    }
    const managed = (name: string) => ({ hosting: "managed" as const, url: `https://${name}.convex.cloud`, team: 551884 });
    for (const name of ["jive-sh", "open-empires"])
      await ctx.db.insert("organizations", { name, ownerAccountId: owner, seeded: true, convexServer: managed(name) });
    await ctx.db.insert("organizations", { name: "ownerless", seeded: true, convexServer: managed("ownerless") });
    return { owner, other };
  });
  await t.mutation(internal.organizations.initializeMemberships, {});
  expect((await t.query(api.organizations.list, { sessionToken: token })).map(({ name }) => name)).toEqual(["jive-sh", "open-empires"]);
  expect(await t.query(api.organizations.list, { sessionToken: otherToken })).toEqual([]);
  for (const name of ["jive-sh", "open-empires", "ownerless"]) {
    expect(await maybe(t.query(api.organizations.convexServerUrl, { name, sessionToken: otherToken }))).toEqual(Option.none());
    expect(await maybe(t.query(api.organizations.convexServerUrl, { name }))).toEqual(Option.none());
  }
  expect(await maybe(t.query(api.organizations.convexServerUrl, { name: "ownerless", sessionToken: token }))).toEqual(Option.none());
  expect(
    await t.run((ctx) =>
      ctx.db
        .query("organizationMemberships")
        .withIndex("by_account", (q) => q.eq("accountId", ids.other))
        .take(256),
    ),
  ).toEqual([]);
  expect(await t.action(internal.organizations.membershipCounts, {})).toEqual({ organizations: 3, withoutOwner: 1, registeredWithOwner: 2 });
});

test("a registered organization with no recorded owner gets its owner, and the membership, from the deploy; a name that isn't registered never does", async () => {
  const t = convexTest(schema, modules);
  const token = "registered-owner-session";
  const ids = await t.run(async (ctx) => {
    const owner = await ctx.db.insert("accounts", { username: "registered-owner", webAuthnUserId: "owner", createdAt: Date.now(), platformRole: "admin" });
    await ctx.db.insert("sessions", {
      accountId: owner,
      tokenHash: await sha256Hex(token),
      origin: "browser",
      createdAt: Date.now(),
      expiresAt: Date.now() + 60_000,
    });
    for (const name of ["jive-sh", "not-registered"]) await ctx.db.insert("organizations", { name, seeded: true });
    return { owner };
  });
  await t.mutation(internal.organizations.initializeMemberships, {});
  expect(await t.action(internal.organizations.membershipCounts, {})).toEqual({ organizations: 2, withoutOwner: 2, registeredWithOwner: 0 });
  expect(await t.mutation(internal.organizations.recordRegisteredOwner, { organizationName: "jive-sh" })).toBe(true);
  expect((await t.query(api.organizations.list, { sessionToken: token })).map(({ name }) => name)).toEqual(["jive-sh"]);
  expect(await t.action(internal.organizations.membershipCounts, {})).toEqual({ organizations: 2, withoutOwner: 1, registeredWithOwner: 1 });
  await expect(t.mutation(internal.organizations.recordRegisteredOwner, { organizationName: "not-registered" })).rejects.toThrow(
    "not a registered organization",
  );
  expect(
    await t.run((ctx) =>
      ctx.db
        .query("organizationMemberships")
        .withIndex("by_account", (q) => q.eq("accountId", ids.owner))
        .take(256),
    ),
  ).toHaveLength(1);
});

test("owner promotion and transfer use membership, without a legacy-owner requirement or bypass", async () => {
  const { t, otherToken, other, owner, a } = await fixture();
  await t.mutation(internal.organizationMemberships.set, { organizationId: a, accountId: other, role: "owner" });
  await t.mutation(internal.organizationMemberships.set, { organizationId: a, accountId: owner, ...encodeRole({ role: Option.none() }) });
  const repository = await present(
    t.run((ctx) =>
      ctx.db
        .query("codeRepositories")
        .withIndex("by_organization", (q) => q.eq("organizationId", a))
        .unique(),
    ),
  );
  const target = { organizationId: a, codeRepositoryId: repository._id };
  expect((await t.query(internal.organizations.deployTarget, { ...target, askedByAccountId: other })).status).toBe("allowed");
  expect((await t.query(internal.organizations.deployTarget, { ...target, askedByAccountId: owner })).status).toBe("refused");
  expect(await present(t.query(api.organizations.convexServerUrl, { name: "org-a", sessionToken: otherToken }))).toBe("https://a.example");
});

test("new organization insertion creates its owner's membership in the same transaction", async () => {
  const { t, other, otherToken } = await fixture();
  const created = await t.mutation(internal.organizations.insert, {
    name: "new-org",
    createdByAccountId: other,
    convexServer: { hosting: "selfHosted", url: "https://new.example" },
    repository: { owner: "new-org-owner", name: "new-org", immutableId: "700001", ownerImmutableId: "700002" },
  });
  expect((await t.query(api.organizations.list, { sessionToken: otherToken })).map((org) => org.name)).toEqual(["new-org"]);
  expect(await present(t.run(async (ctx) => Option.getOrThrow(Option.fromNullishOr((await present(ctx.db.get(created))).membershipsInitialized))))).toBe(true);
});

test("membership in A permits A, never B or owner-only nested npm/signing/provisioning", async () => {
  const { t, otherToken, other, a } = await fixture();
  await t.mutation(internal.organizationMemberships.set, { organizationId: a, accountId: other, role: "member" });
  expect((await t.query(api.organizations.list, { sessionToken: otherToken })).map((org) => org.name)).toEqual(["org-a"]);
  expect(await present(t.query(api.organizations.convexServerUrl, { name: "org-a", sessionToken: otherToken }))).toBe("https://a.example");
  expect(await maybe(t.query(api.organizations.convexServerUrl, { name: "org-b", sessionToken: otherToken }))).toEqual(Option.none());
  const repository = { sessionToken: otherToken, repositoryOwner: "repo-owner", repositoryName: "a" };
  await expect(t.query(api.npmSessions.status, repository)).rejects.toThrow();
  await expect(t.action(api.npmSessions.markPasskeyRegistered, repository)).rejects.toThrow();
  const result = await t.action(api.provision.default, {
    sessionToken: otherToken,
    kind: "convex-deployment",
    instance: { name: "org-a" },
    pipeline: { repository: { owner: "repo-owner", name: "a" } },
  });
  expect(result.status).toBe("refused");
});

test("revocation immediately removes direct/nested/list access without legacy-owner bypass or migration resurrection", async () => {
  const { t, token, owner, a } = await fixture();
  await t.mutation(internal.organizationMemberships.set, { organizationId: a, accountId: owner, ...encodeRole({ role: Option.none() }) });
  await t.mutation(internal.organizations.initializeMemberships, {});
  expect((await t.query(api.organizations.list, { sessionToken: token })).map((org) => org.name)).toEqual(["org-b"]);
  expect(await maybe(t.query(api.organizations.convexServerUrl, { name: "org-a", sessionToken: token }))).toEqual(Option.none());
  await expect(t.query(api.npmSessions.status, { sessionToken: token, repositoryOwner: "repo-owner", repositoryName: "a" })).rejects.toThrow();
  expect(await present(t.run(async (ctx) => Option.getOrThrow(Option.fromNullishOr((await present(ctx.db.get(a))).ownerAccountId))))).toBe(owner);
});

test("a revoked or expired session cannot use a still-current membership", async () => {
  const { t, token } = await fixture();
  await t.run(async (ctx) => {
    for (const session of await ctx.db.query("sessions").withIndex("by_creation_time").take(256)) await ctx.db.patch(session._id, { revokedAt: Date.now() });
  });
  await expect(t.query(api.organizations.list, { sessionToken: token })).rejects.toThrow("no live session");
  expect(await maybe(t.query(api.organizations.convexServerUrl, { name: "org-a", sessionToken: token }))).toEqual(Option.none());
  await t.run(async (ctx) => {
    for (const session of await ctx.db.query("sessions").withIndex("by_creation_time").take(256))
      await ctx.db.replace(session._id, { ...Struct.omit(session, ["revokedAt"]), expiresAt: 0 });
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
  await t.run((ctx) => ctx.db.patch(a, { convexServer: { hosting: "managed", url: "https://a.example", team: 551884 } }));
  const restoreVariables = rememberVariables(["CONVEX_TEAM_ID", "CONVEX_TEAM_ACCESS_TOKEN"]);
  process.env["CONVEX_TEAM_ID"] = "551884";
  process.env["CONVEX_TEAM_ACCESS_TOKEN"] = "test-only";
  const requested = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  const restoreFetch = answerRequests(async () => {
    requested.resolve();
    await released.promise;
    return Response.json({ seedStatus: "complete", metrics: { calls: { unit: "calls", usage: { current_month: 99 } } } });
  });
  try {
    const pending = t.action(api.organizations.usage, { sessionToken: token });
    await requested.promise;
    await t.mutation(internal.organizationMemberships.set, { organizationId: a, accountId: owner, ...encodeRole({ role: Option.none() }) });
    released.resolve();
    expect(await pending).toEqual([]);
  } finally {
    released.resolve();
    restoreFetch();
    restoreVariables();
  }
});

test("revocation during person provisioning withholds returned credentials", async () => {
  const { t, token, owner, a } = await fixture();
  const implementation = firstOf(Option.getOrThrow(Arr.findFirst(RESOURCE_KINDS, (kind) => kind.kind === "convex-deployment")).implementations);
  await t.run((ctx) => ctx.db.insert("resourceImplementations", { organizationId: a, kind: "convex-deployment", implementation: implementation.packageName }));
  const requested = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  const provider = spyOn(implementation, "ensureInstance").mockImplementation(async () => {
    requested.resolve();
    await released.promise;
    return { status: "ready", instanceId: a, instance: { name: "org-a" }, outputs: { deployKey: "must-not-escape" } };
  });
  try {
    const pending = t.action(api.provision.default, {
      sessionToken: token,
      kind: "convex-deployment",
      instance: { name: "org-a" },
      pipeline: { repository: { owner: "repo-owner", name: "a" } },
    });
    await requested.promise;
    await t.mutation(internal.organizationMemberships.set, { organizationId: a, accountId: owner, ...encodeRole({ role: Option.none() }) });
    released.resolve();
    const result = await pending;
    expect(result.status).toBe("refused");
    expect(JSON.stringify(result)).not.toContain("must-not-escape");
  } finally {
    released.resolve();
    provider.mockRestore();
  }
});

test("organization deployment keys add environment scopes only for the bound owner's shared deploy job", async () => {
  const { t, token, a } = await fixture();
  const pipelineToken = "fixture-pipeline-session";
  const pipelineHash = await sha256Hex(pipelineToken);
  const url = "https://org-a.convex.cloud";
  const server = { hosting: "managed" as const, team: 1, url };
  const githubOwner = { id: "42", login: "repo-owner" };
  const { repositoryId, pipelineId, job } = await t.run(async (ctx) => {
    const repository = await present(ctx.db.query("codeRepositories").withIndex("by_creation_time").unique());
    await ctx.db.patch(repository._id, { repositoryOwnerId: githubOwner.id });
    await ctx.db.insert("resourceImplementations", {
      organizationId: a,
      kind: "convex-deployment",
      implementation: "jive-connector-backend-host-convex",
    });
    const job = { ref: "refs/heads/main", refProtected: false, eventName: "push" as const, jobWorkflowRef: SHARED_PIPELINE_WORKFLOW_REF };
    const pipelineId = await ctx.db.insert("pipelineSessions", {
      tokenHash: pipelineHash,
      codeRepositoryId: repository._id,
      repository: { owner: repository.owner, name: repository.name },
      environment: "production",
      workflowFile: "pipeline.yml",
      job,
      createdAt: Date.now(),
      expiresAt: Date.now() + 60_000,
    });
    return { repositoryId: repository._id, pipelineId, job };
  });
  const bound = { ...server, codeRepositoryId: repositoryId };
  const params = { kind: "convex-deployment", instance: { name: "org-a" } };
  const provision = () => t.action(api.provision.default, { ...params, sessionToken: pipelineToken });
  const decodeMinted = Schema.decodeUnknownSync(Schema.Struct({ name: Schema.String, expiresAt: Schema.Number, allowedActions: Schema.Array(Schema.String) }));
  const minted: Array<ReturnType<typeof decodeMinted>> = [];
  const baseActions = [
    "deployment:deploy",
    "deployment:functions:runInternalQueries",
    "deployment:functions:runInternalMutations",
    "deployment:functions:runInternalActions",
    "deployment:data:view",
  ];
  const management = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      if (request.method === "POST" && path === "/deployments/d-org-a/create_deploy_key") {
        minted.push(decodeMinted(await request.json()));
        return Response.json({ deployKey: "fixture-deploy-key" });
      }
      if (request.method !== "GET") return emptyResponse(405);
      switch (path) {
        case "/teams/1/projects/org-a":
          return Response.json({ id: 1, slug: "org-a" });
        case "/teams/1/projects/jive-server":
          return Response.json({ id: 2, slug: "jive-server" });
        case "/projects/1/list_deployments":
          return Response.json([{ name: "d-org-a", deploymentUrl: url, deploymentType: "prod", kind: "cloud" }]);
        case "/projects/2/list_deployments":
          return Response.json([{ name: "d-main", deploymentUrl: "https://main.convex.cloud", deploymentType: "prod", kind: "cloud" }]);
        default:
          return emptyResponse(404);
      }
    },
  });
  const env = {
    CONVEX_TEAM_ID: "1",
    CONVEX_TEAM_ACCESS_TOKEN: "fixture-token",
    CONVEX_MANAGEMENT_API_URL: management.url.origin,
  };
  const restoreVariables = rememberVariables(Object.keys(env));
  Object.assign(process.env, env);
  try {
    await t.run((ctx) => ctx.db.patch(a, { convexServer: server, githubOwner }));
    expect(await provision()).toMatchObject({ status: "ready" });
    expect(lastOf(minted).allowedActions).toEqual(baseActions);
    expect(await present(t.run((ctx) => ctx.db.get(a)))).toMatchObject({ convexServer: { codeRepositoryId: repositoryId } });

    const before = Date.now();
    expect(await provision()).toMatchObject({ status: "ready", outputs: { url, deployKey: "fixture-deploy-key" } });
    expect(lastOf(minted).allowedActions).toEqual([...baseActions, "deployment:env:view", "deployment:env:write"]);
    expect(lastOf(minted).expiresAt).toBeGreaterThanOrEqual(before + 3_600_000);
    expect(lastOf(minted).expiresAt).toBeLessThanOrEqual(Date.now() + 3_600_000);

    expect(
      await t.action(api.provision.default, {
        ...params,
        sessionToken: token,
        pipeline: { repository: { owner: "repo-owner", name: "a" } },
      }),
    ).toMatchObject({ status: "ready" });
    expect(lastOf(minted).allowedActions).toEqual(baseActions);

    for (const maybeOwner of [Option.some({ ...githubOwner, id: "43" }), Option.none()]) {
      await t.run(async (ctx) => {
        const organization = Struct.omit(await present(ctx.db.get(a)), ["githubOwner"]);
        await ctx.db.replace(a, { ...organization, ...optionalField("githubOwner", maybeOwner) });
      });
      expect(await provision()).toMatchObject({ status: "ready" });
      expect(lastOf(minted).allowedActions).toEqual(baseActions);
    }

    await t.run((ctx) => ctx.db.patch(a, { githubOwner, convexServer: { ...bound, url: "https://other.convex.cloud" } }));
    expect(await provision()).toMatchObject({ status: "refused", reason: expect.stringContaining("production deployment is the one recorded") });
    await t.run(async (ctx) => {
      await ctx.db.patch(a, { convexServer: bound });
      await ctx.db.patch(pipelineId, { job: { ...job, jobWorkflowRef: "repo-owner/a/.github/workflows/pipeline.yml@refs/heads/main" } });
    });
    expect(await provision()).toMatchObject({ status: "refused", reason: expect.stringContaining("shared pipeline") });
    expect(minted).toHaveLength(5);
  } finally {
    management.stop(true);
    restoreVariables();
  }
});

test("organization deployment keys recognize an explicitly registered repository's immutable owner", async () => {
  const t = convexTest(schema, modules);
  const server = { hosting: "managed" as const, team: 1, url: "https://open-empires.example" };
  const ids = await t.run(async (ctx) => {
    const organizationId = await ctx.db.insert("organizations", { name: "open-empires", seeded: true, convexServer: server });
    const codeRepositoryId = await ctx.db.insert("codeRepositories", {
      organizationId,
      repositoryId: "1475377365",
      repositoryOwnerId: "262308468",
      owner: "open-empires",
      name: "open-empires-organization",
    });
    return { organizationId, codeRepositoryId };
  });
  const target = () => t.query(internal.organizations.deployTarget, ids);

  expect(await target()).toMatchObject({ status: "allowed", mayManageEnvironment: false });
  await t.run((ctx) => ctx.db.patch(ids.organizationId, { convexServer: { ...server, codeRepositoryId: ids.codeRepositoryId } }));
  expect(await target()).toMatchObject({ status: "allowed", mayManageEnvironment: true });
  await t.run((ctx) => ctx.db.patch(ids.codeRepositoryId, { repositoryOwnerId: "transferred-owner" }));
  expect(await target()).toMatchObject({ status: "allowed", mayManageEnvironment: false });
  await t.run(async (ctx) => {
    await ctx.db.patch(ids.codeRepositoryId, { repositoryOwnerId: "262308468" });
    await ctx.db.patch(ids.organizationId, { githubOwner: { id: "different-owner", login: "different-owner" } });
  });
  expect(await target()).toMatchObject({ status: "allowed", mayManageEnvironment: false });
});

test("CI query is scoped to immutable registered repository identity and its own name, and writes no state", async () => {
  const { t } = await fixture();
  const query = api.organizationBuildPlan.authenticatedUrl;
  const connections = api.organizationBuildPlan.authenticatedConnections;
  const identity = {
    issuer: "https://token.actions.githubusercontent.com",
    subject: "build",
    repository_id: "a",
    repository_owner_id: "owner",
    repository: "repo-owner/a",
    workflow_ref: "repo-owner/a/.github/workflows/pipeline.yml@refs/heads/main",
    job_workflow_ref: SHARED_PIPELINE_WORKFLOW_REF,
    ref: "refs/heads/main",
    event_name: "push",
    runner_environment: "github-hosted",
    ref_protected: "false",
  };
  const prIdentity = {
    ...identity,
    event_name: "pull_request",
    ref: "refs/pull/9/merge",
    workflow_ref: "repo-owner/a/.github/workflows/pipeline.yml@refs/pull/9/merge",
  };
  const branchIdentity = { ...identity, ref: "refs/heads/feature/obs", workflow_ref: "repo-owner/a/.github/workflows/pipeline.yml@refs/heads/feature/obs" };
  const state = () =>
    t.run(async (ctx) => ({
      organizations: await ctx.db.query("organizations").withIndex("by_creation_time").take(256),
      repositories: await ctx.db.query("codeRepositories").withIndex("by_creation_time").take(256),
      sessions: await ctx.db.query("pipelineSessions").withIndex("by_creation_time").take(256),
    }));
  const before = await state();
  expect(await maybe(t.query(query, { name: "org-a" }))).toEqual(Option.none());
  expect(await present(t.withIdentity(identity).query(query, { name: "org-a" }))).toBe("https://a.example");
  expect(await present(t.withIdentity({ ...identity, event_name: "workflow_dispatch" }).query(query, { name: "org-a" }))).toBe("https://a.example");
  expect(await present(t.withIdentity(branchIdentity).query(query, { name: "org-a" }))).toBe("https://a.example");
  expect(await present(t.withIdentity({ ...branchIdentity, event_name: "workflow_dispatch" }).query(query, { name: "org-a" }))).toBe("https://a.example");
  expect(await present(t.withIdentity(prIdentity).query(query, { name: "org-a" }))).toBe("https://a.example");
  // Cross-org isolation holds for main, non-main, and pull_request CI jobs alike.
  expect(await maybe(t.withIdentity(identity).query(query, { name: "org-b" }))).toEqual(Option.none());
  expect(await maybe(t.withIdentity(branchIdentity).query(query, { name: "org-b" }))).toEqual(Option.none());
  expect(await maybe(t.withIdentity(prIdentity).query(query, { name: "org-b" }))).toEqual(Option.none());
  for (const changed of [
    { repository_id: "foreign" },
    { repository_owner_id: "foreign" },
    { issuer: "https://foreign.example" },
    { job_workflow_ref: "foreign" },
    { job_workflow_ref: "other-org/jive/.github/workflows/reusable-pipeline.yml@refs/heads/main" },
    { ref: "refs/tags/v1.0.0" },
    { ref: "refs/pull/9/merge" },
    { event_name: "pull_request" },
    { event_name: "pull_request_target" },
    { event_name: "schedule" },
    { runner_environment: "self-hosted" },
  ]) {
    expect(await maybe(t.withIdentity({ ...identity, ...changed }).query(query, { name: "org-a" }))).toEqual(Option.none());
  }
  // Deploy-only connection catalog still refuses non-main and pull_request jobs even with an environment.
  expect(Option.fromNullishOr(await t.withIdentity({ ...branchIdentity, environment: "latest" }).query(connections, { name: "org-a" }))).toEqual(Option.none());
  expect(Option.fromNullishOr(await t.withIdentity({ ...prIdentity, environment: "latest" }).query(connections, { name: "org-a" }))).toEqual(Option.none());
  expect(await state()).toEqual(before);
});

test("CI query answers a repository no row registers through the organization bound to its GitHub owner, and no other organization", async () => {
  const t = convexTest(schema, modules);
  const query = api.organizationBuildPlan.authenticatedUrl;
  const connections = api.organizationBuildPlan.authenticatedConnections;
  await t.run(async (ctx) => {
    const jive = await ctx.db.insert("organizations", {
      name: "jive-sh",
      seeded: true,
      githubOwner: { id: "214628231", login: "jive-sh" },
      convexServer: { hosting: "selfHosted", url: "https://jive-sh.example" },
    });
    await ctx.db.insert("organizations", {
      name: "open-empires",
      seeded: true,
      githubOwner: { id: "262308468", login: "open-empires" },
      convexServer: { hosting: "selfHosted", url: "https://open-empires.example" },
    });
    const registeredElsewhere = await ctx.db.insert("organizations", {
      name: "org-a",
      seeded: true,
      convexServer: { hosting: "selfHosted", url: "https://a.example" },
    });
    // A repository of jive-sh's GitHub owner that a row registers to another organization: the row decides.
    await ctx.db.insert("codeRepositories", {
      organizationId: registeredElsewhere,
      repositoryId: "registered-elsewhere",
      repositoryOwnerId: "214628231",
      owner: "jive-sh",
      name: "registered-elsewhere",
    });
    return jive;
  });
  const docs = {
    issuer: "https://token.actions.githubusercontent.com",
    subject: "build",
    repository_id: "docs-id",
    repository_owner_id: "214628231",
    repository: "jive-sh/docs",
    workflow_ref: "jive-sh/docs/.github/workflows/pipeline.yml@refs/heads/main",
    job_workflow_ref: SHARED_PIPELINE_WORKFLOW_REF,
    ref: "refs/heads/main",
    event_name: "push",
    runner_environment: "github-hosted",
    ref_protected: "false",
  };
  const docsPr = {
    ...docs,
    event_name: "pull_request",
    ref: "refs/pull/1/merge",
    workflow_ref: "jive-sh/docs/.github/workflows/pipeline.yml@refs/pull/1/merge",
  };
  const docsBranch = { ...docs, ref: "refs/heads/feature", workflow_ref: "jive-sh/docs/.github/workflows/pipeline.yml@refs/heads/feature" };
  const state = () =>
    t.run(async (ctx) => ({
      organizations: await ctx.db.query("organizations").withIndex("by_creation_time").take(256),
      repositories: await ctx.db.query("codeRepositories").withIndex("by_creation_time").take(256),
      sessions: await ctx.db.query("pipelineSessions").withIndex("by_creation_time").take(256),
    }));
  const before = await state();

  for (const event_name of ["push", "workflow_dispatch"]) {
    expect(await present(t.withIdentity({ ...docs, event_name }).query(query, { name: "jive-sh" }))).toBe("https://jive-sh.example");
    expect(await present(t.withIdentity({ ...docsBranch, event_name }).query(query, { name: "jive-sh" }))).toBe("https://jive-sh.example");
  }
  expect(await present(t.withIdentity(docsPr).query(query, { name: "jive-sh" }))).toBe("https://jive-sh.example");
  // Another organization's name, and a repository of another organization's owner asking for jive-sh.
  expect(await maybe(t.withIdentity(docs).query(query, { name: "open-empires" }))).toEqual(Option.none());
  expect(await maybe(t.withIdentity(docsPr).query(query, { name: "open-empires" }))).toEqual(Option.none());
  expect(
    await maybe(
      t
        .withIdentity({
          ...docs,
          repository_id: "oe-id",
          repository_owner_id: "262308468",
          repository: "open-empires/site",
          workflow_ref: "open-empires/site/.github/workflows/pipeline.yml@refs/heads/main",
        })
        .query(query, { name: "jive-sh" }),
    ),
  ).toEqual(Option.none());
  expect(
    await maybe(
      t
        .withIdentity({
          ...docsPr,
          repository_id: "oe-id",
          repository_owner_id: "262308468",
          repository: "open-empires/site",
          workflow_ref: "open-empires/site/.github/workflows/pipeline.yml@refs/pull/1/merge",
        })
        .query(query, { name: "jive-sh" }),
    ),
  ).toEqual(Option.none());
  expect(await maybe(t.withIdentity({ ...docs, repository_owner_id: "no-organization-binds-this" }).query(query, { name: "jive-sh" }))).toEqual(Option.none());
  // A registered repository is its row's organization's, even when the owner is bound to another.
  const registered = {
    ...docs,
    repository_id: "registered-elsewhere",
    repository: "jive-sh/registered-elsewhere",
    workflow_ref: "jive-sh/registered-elsewhere/.github/workflows/pipeline.yml@refs/heads/main",
  };
  expect(await present(t.withIdentity(registered).query(query, { name: "org-a" }))).toBe("https://a.example");
  expect(await maybe(t.withIdentity(registered).query(query, { name: "jive-sh" }))).toEqual(Option.none());
  // Every check a registered repository's job passes still holds for one its owner's binding finds.
  for (const changed of [
    { issuer: "https://foreign.example" },
    { job_workflow_ref: SHARED_PIPELINE_WORKFLOW_REF.replace("main", "other") },
    { job_workflow_ref: "jive-sh/docs/.github/workflows/pipeline.yml@refs/heads/main" },
    { job_workflow_ref: "fork-owner/jive/.github/workflows/reusable-pipeline.yml@refs/heads/main" },
    { workflow_ref: "jive-sh/docs/.github/workflows/other.yml@refs/heads/main" },
    { ref: "refs/tags/v1.0.0" },
    { ref: "refs/pull/1/merge" },
    { event_name: "pull_request" },
    { event_name: "pull_request_target" },
    { event_name: "schedule" },
    { runner_environment: "self-hosted" },
  ]) {
    expect(await maybe(t.withIdentity({ ...docs, ...changed }).query(query, { name: "jive-sh" }))).toEqual(Option.none());
  }
  // Untrusted workflow ref on a pull_request job is also refused.
  expect(
    await maybe(
      t
        .withIdentity({ ...docsPr, job_workflow_ref: "fork-owner/jive/.github/workflows/reusable-pipeline.yml@refs/heads/main" })
        .query(query, { name: "jive-sh" }),
    ),
  ).toEqual(Option.none());
  expect(
    await maybe(t.withIdentity({ ...docsPr, workflow_ref: "jive-sh/docs/.github/workflows/other.yml@refs/pull/1/merge" }).query(query, { name: "jive-sh" })),
  ).toEqual(Option.none());
  // The connection catalog still answers only a registered repository's deploy job.
  expect(Option.fromNullishOr(await t.withIdentity({ ...docs, environment: "Production" }).query(connections, { name: "jive-sh" }))).toEqual(Option.none());
  // Reading registers nothing: the repository gets its row only when its deploy job signs in.
  expect(await state()).toEqual(before);
});
