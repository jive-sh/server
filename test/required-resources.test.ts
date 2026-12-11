import { expect, test } from "bun:test";
import { ConvexError } from "convex/values";
import { convexTest } from "convex-test";
import { api, internal } from "../convex/_generated/api";
import { NOT_A_MEMBER } from "../convex/model/organizationMembership";
import { NOT_THE_OWNER } from "../convex/model/organizationOwner";
import { deployTargetOf } from "../convex/model/deployTarget";
import { verifyRequiredRepository } from "../convex/model/requiredResources";
import { authorizePipelineIdentity } from "../convex/model/pipelineCaller";
import { Effect } from "effect";
import { NOT_SIGNED_IN } from "../convex/model/sessions";
import { sha256Hex } from "../convex/model/tokens";
import schema from "../convex/schema";

const modules = {
  "../convex/_generated/api.js": () => import("../convex/_generated/api.js"),
  "../convex/organizations.ts": () => import("../convex/organizations"),
  "../convex/pipelineSessions.ts": () => import("../convex/pipelineSessions"),
};

/** ozyman42/jive-organization, as GitHub names it: repository id 1492064573, owner id 5025138. */
const OZYMAN42_REPOSITORY = {
  id: "ozyman42/jive-organization", immutableId: "1492064573", ownerImmutableId: "5025138", organization: "ozyman42",
  name: "jive-organization", visibility: "private", defaultBranch: "main", protected: true, url: "https://github.com/ozyman42/jive-organization",
};

const verifiedServer = { hosting: "managed" as const, url: "https://aware-ant-64.convex.cloud", team: 551884 };
const verifiedRepository = { id: OZYMAN42_REPOSITORY.id, immutableId: "1492064573", ownerImmutableId: "5025138", owner: "ozyman42", name: "jive-organization" };

const SHARED_PIPELINE = "jive-sh/jive/.github/workflows/reusable-pipeline.yml@refs/heads/main";

async function fixture() {
  const t = convexTest(schema, modules);
  const rows = await t.run(async ({ db }) => {
    const createdAt = Date.now();
    const makeUser = async (sessionToken: string) => {
      const accountId = await db.insert("accounts", { username: sessionToken, webAuthnUserId: sessionToken, createdAt });
      await db.insert("sessions", { accountId, tokenHash: await sha256Hex(sessionToken), origin: "browser", createdAt, expiresAt: createdAt + 24 * 3600_000 });
      return accountId;
    };
    const owner = await makeUser("owner");
    const member = await makeUser("member");
    const otherOwner = await makeUser("other-owner");
    await makeUser("stranger");
    const server = verifiedServer;
    const organization = await db.insert("organizations", { name: "ozyman42", convexServer: server, createdByAccountId: owner, ownerAccountId: owner });
    const other = await db.insert("organizations", { name: "elsewhere", convexServer: { ...server, url: "https://other.convex.cloud" }, createdByAccountId: otherOwner, ownerAccountId: otherOwner });
    await db.insert("organizationMemberships", { organizationId: organization, accountId: owner, role: "owner" });
    await db.insert("organizationMemberships", { organizationId: organization, accountId: member, role: "member" });
    await db.insert("organizationMemberships", { organizationId: other, accountId: otherOwner, role: "owner" });
    const registered = await db.insert("organizations", { name: "open-empires", seeded: true, convexServer: { ...server, url: "https://open-empires.convex.cloud" } });
    await db.insert("organizationMemberships", { organizationId: registered, accountId: owner, role: "owner" });
    return { organization, other, registered };
  });
  const choose = (sessionToken: string, overrides: Partial<{ name: string; verifiedServer: typeof verifiedServer }> = {}) =>
    t.mutation(internal.organizations.recordRequiredResource, {
      sessionToken, name: "ozyman42", resource: "infrastructureRepository", verifiedServer, repository: verifiedRepository, ...overrides,
    });
  return { t, ...rows, choose };
}

const pipelineCaller = (overrides: Partial<{ repositoryId: string; repositoryOwnerId: string }> = {}) => ({
  repositoryId: OZYMAN42_REPOSITORY.immutableId,
  repositoryOwnerId: OZYMAN42_REPOSITORY.ownerImmutableId,
  repository: { owner: "ozyman42", name: "jive-organization" },
  environment: "latest",
  workflowFile: "pipeline.yml",
  job: { ref: "refs/heads/main", refProtected: false, eventName: "push" as const, jobWorkflowRef: SHARED_PIPELINE },
  ...overrides,
});

test("an organization requires its infrastructure repository, from its own git host connector", async () => {
  const { t } = await fixture();
  expect(await t.query(api.organizations.requiredResources, { sessionToken: "member", name: "ozyman42" })).toEqual([{
    name: "infrastructureRepository", provider: "git-host", type: "repository", label: "Infrastructure repository",
    chosen: false,
  }]);
});

test("the required repository is visible on self-hosted setups even when proof configuration is missing", async () => {
  const { t, organization } = await fixture();
  await t.run(({ db }) => db.patch(organization, { selfHostedRepositoryProofRequired: true, convexServer: { hosting: "selfHosted", url: "https://self-hosted.example" } }));
  expect(await t.query(api.organizations.requiredResources, { sessionToken: "owner", name: "ozyman42" })).toMatchObject([{ name: "infrastructureRepository", chosen: false }]);
});

test("the owner records the verified repository by both of GitHub's ids", async () => {
  const { t, organization, choose } = await fixture();
  expect(await choose("owner")).toEqual({ status: "recorded", repository: { owner: "ozyman42", name: "jive-organization" } });
  const recorded = await t.run(async ({ db }) => {
    const row = await db.query("codeRepositories").withIndex("by_organization", (q) => q.eq("organizationId", organization)).unique();
    return { row, server: (await db.get(organization))?.convexServer };
  });
  expect(recorded.row).toMatchObject({ repositoryId: "1492064573", repositoryOwnerId: "5025138", owner: "ozyman42", name: "jive-organization" });
  expect(recorded.server?.codeRepositoryId).toBe(recorded.row!._id);
  expect((await t.query(api.organizations.requiredResources, { sessionToken: "owner", name: "ozyman42" }))[0]?.chosen).toBe(true);
});

test("choosing the same repository again changes nothing; choosing another is refused", async () => {
  const { t, organization, choose } = await fixture();
  await choose("owner");
  expect(await choose("owner")).toEqual({ status: "recorded", repository: { owner: "ozyman42", name: "jive-organization" } });
  await t.run(async ({ db }) => {
    const chosen = await db.query("organizationRequiredResources").withIndex("by_organization_and_name", (q) => q.eq("organizationId", organization)).collect();
    expect(chosen).toHaveLength(1);
    await db.patch(chosen[0]!.codeRepositoryId, { repositoryId: "999" });
  });
  expect(await choose("owner")).toEqual({ status: "refused", reason: "ozyman42's infrastructure repository is already chosen." });
});

test("only the owner may choose: a member, someone outside it and a signed-out caller are refused before anything is read", async () => {
  const { t } = await fixture();
  const choose = (sessionToken: string) => t.action(api.organizations.chooseRequiredResource, {
    sessionToken, name: "ozyman42", resource: "infrastructureRepository", connection: "github:fixture", instance: OZYMAN42_REPOSITORY.id,
  });
  await expect(choose("member")).rejects.toThrow(new ConvexError(NOT_THE_OWNER));
  await expect(choose("stranger")).rejects.toThrow(new ConvexError(NOT_A_MEMBER));
  await expect(choose("nobody")).rejects.toThrow(new ConvexError(NOT_SIGNED_IN));
});

test("a repository another organization holds is refused, whoever owns its row now", async () => {
  const { t, other, choose } = await fixture();
  await t.run(async ({ db }) => {
    await db.insert("codeRepositories", { organizationId: other, repositoryId: "1492064573", repositoryOwnerId: "1", owner: "someone", name: "renamed" });
  });
  expect(await choose("owner")).toEqual({ status: "refused", reason: "ozyman42/jive-organization belongs to another organization." });
});

test("a server already deployed by another repository is refused", async () => {
  const { t, organization, choose } = await fixture();
  await t.run(async ({ db }) => {
    const codeRepositoryId = await db.insert("codeRepositories", { organizationId: organization, repositoryId: "7", repositoryOwnerId: "5025138", owner: "ozyman42", name: "older" });
    const server = (await db.get(organization))!.convexServer!;
    await db.patch(organization, { convexServer: { ...server, codeRepositoryId } });
  });
  expect(await choose("owner")).toEqual({ status: "refused", reason: "ozyman42's Convex server is already deployed by another repository." });
});

test("after the choice, the repository's deploy job signs in by both ids; the same repository id under another owner does not", async () => {
  const { t, organization, choose } = await fixture();
  expect(await t.mutation(internal.pipelineSessions.open, { caller: pipelineCaller(), tokenHash: "before" })).toMatchObject({ status: "unregistered" });
  await choose("owner");
  expect(await t.mutation(internal.pipelineSessions.open, { caller: pipelineCaller(), tokenHash: "after" })).toMatchObject({ status: "opened", joinedOrganization: false });
  expect(await t.mutation(internal.pipelineSessions.open, { caller: pipelineCaller({ repositoryOwnerId: "666" }), tokenHash: "transferred" })).toMatchObject({ status: "unregistered" });
  const codeRepositoryId = (await t.run(({ db }) => db.query("codeRepositories").withIndex("by_organization", (q) => q.eq("organizationId", organization)).unique()))!._id;
  expect(await t.query(internal.organizations.deployTarget, { organizationId: organization, codeRepositoryId })).toMatchObject({ status: "allowed", mayManageEnvironment: true });
});

test("the mutation that records the choice decides the owner again: a member's session is refused there too", async () => {
  const { t } = await fixture();
  await expect(t.mutation(internal.organizations.recordRequiredResource, {
    sessionToken: "member", name: "ozyman42", resource: "infrastructureRepository", verifiedServer, repository: verifiedRepository,
  })).rejects.toThrow(new ConvexError(NOT_THE_OWNER));
});

test("a repository whose owner is the GitHub account another organization is bound to is refused, though it has no row yet", async () => {
  const { t, choose } = await fixture();
  await t.run(async ({ db }) => { await db.insert("organizations", { name: "owner-bound", seeded: true, githubOwner: { id: "5025138", login: "ozyman42" } }); });
  expect(await choose("owner")).toEqual({ status: "refused", reason: "ozyman42/jive-organization belongs to another organization." });
});

test("a registered organization (seeded open-empires) can't choose: its registration names its repository, and its server stays bound", async () => {
  const { t, registered, choose } = await fixture();
  expect(await choose("owner", { name: "open-empires" })).toEqual({
    status: "refused", reason: "open-empires is registered with Jive, so its repositories come from its registration.",
  });
  expect((await t.run(({ db }) => db.get(registered)))?.convexServer?.codeRepositoryId).toBeUndefined();
});

test("a chosen repository verifies its owner only where no registration or bound GitHub account decides", async () => {
  const { t, registered } = await fixture();
  const decided = await t.run(async ({ db }) => {
    const repository = await db.insert("codeRepositories", { organizationId: registered, repositoryId: "1475377365", repositoryOwnerId: "999", owner: "open-empires", name: "open-empires-organization" });
    const organization = (await db.get(registered))!;
    await db.patch(registered, { convexServer: { ...organization.convexServer!, codeRepositoryId: repository } });
    return deployTargetOf({ organization: (await db.get(registered))!, repository: (await db.get(repository))!, boundRepository: (await db.get(repository))!, chosenAsRequired: true });
  });
  expect(decided).toMatchObject({ status: "allowed", mayManageEnvironment: false });
});

test("a pipeline token is read under its issuer's connector's claim names, and an issuer no connector declares is refused", () => {
  const claims = {
    issuer: "https://token.actions.githubusercontent.com", repository_id: "1492064573", repository_owner_id: "5025138", repository: "ozyman42/jive-organization",
    workflow_ref: "ozyman42/jive-organization/.github/workflows/pipeline.yml@refs/heads/main", job_workflow_ref: SHARED_PIPELINE, ref: "refs/heads/main",
    event_name: "push", runner_environment: "github-hosted", ref_protected: "false", environment: "latest",
  };
  const read = Effect.runSync(Effect.result(authorizePipelineIdentity(claims)));
  expect(read._tag === "Success" ? { id: read.success.repositoryId, owner: read.success.repositoryOwnerId } : read).toEqual({ id: "1492064573", owner: "5025138" });
  const other = Effect.runSync(Effect.result(authorizePipelineIdentity({ ...claims, issuer: "https://example.com" })));
  expect(other._tag === "Failure" ? other.failure.reason : other).toBe("the caller's token comes from no git host connector Jive installs");
});

test("a repository verified for a different managed deployment cannot be recorded", async () => {
  const { t, organization, choose } = await fixture();
  expect(await choose("owner", { verifiedServer: { ...verifiedServer, url: "https://different.convex.cloud" } })).toEqual({
    status: "refused", reason: "The organization server changed while verifying its repository.",
  });
  expect(await t.run(({ db }) => db.query("codeRepositories").withIndex("by_organization", (q) => q.eq("organizationId", organization)).collect())).toEqual([]);
});

test("a self-hosted server cannot vouch for a repository from its own deployment", async () => {
  expect(await verifyRequiredRepository({
    organization: "ozyman42", server: { hosting: "selfHosted", url: "https://example.invalid" },
    ownerToken: "unused", choice: { resource: "infrastructureRepository", connection: "github:fixture", instance: "owner/repo" },
  })).toEqual({ status: "refused", reason: "A self-hosted server needs independent proof of repository control." });
});

test("Jive verifies the repository at the recorded production deployment without forwarding a team credential", async () => {
  const previousFetch = globalThis.fetch;
  const management = "https://management.example.test";
  const env = {
    CONVEX_TEAM_ID: String(verifiedServer.team),
    CONVEX_TEAM_ACCESS_TOKEN: "fake-team-token",
    CONVEX_MANAGEMENT_API_URL: management,
  };
  const previousEnv = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  const choice = { resource: "infrastructureRepository", connection: "github:fixture", instance: OZYMAN42_REPOSITORY.id };
  const deployments = (name: string, deploymentUrl: string) => [{ name, deploymentUrl, deploymentType: "prod", kind: "cloud" }];
  let checkedChoices = 0;
  globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.origin === management) {
      expect(request.headers.get("authorization")).toBe("Bearer fake-team-token");
      switch (url.pathname) {
        case "/teams/551884/projects/ozyman42": return Response.json({ id: 1, slug: "ozyman42" });
        case "/teams/551884/projects/jive-server": return Response.json({ id: 2, slug: "jive-server" });
        case "/projects/1/list_deployments": return Response.json(deployments("aware-ant-64", verifiedServer.url));
        case "/projects/2/list_deployments": return Response.json(deployments("central-deployment", "https://central-deployment.convex.cloud"));
      }
    }
    if (url.href !== `${verifiedServer.url}/api/action`) throw new Error("Unexpected test request");
    expect(request.redirect).toBe("error");
    expect(request.headers.get("authorization")).toBe("Bearer fake-owner-token");
    expect(await request.json()).toEqual({ path: "connectors:verifyRepositoryChoice", args: choice, format: "json" });
    checkedChoices++;
    return Response.json({ status: "success", value: { status: "verified", repository: verifiedRepository } });
  }, { preconnect: previousFetch.preconnect });
  try {
    expect(await verifyRequiredRepository({ organization: "ozyman42", server: verifiedServer, ownerToken: "fake-owner-token", choice }))
      .toEqual({ status: "verified", repository: verifiedRepository });
    expect(await verifyRequiredRepository({
      organization: "ozyman42", server: { ...verifiedServer, url: "https://different.convex.cloud" }, ownerToken: "fake-owner-token", choice,
    })).toMatchObject({ status: "refused" });
    expect(checkedChoices).toBe(1);
  } finally {
    globalThis.fetch = previousFetch;
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("self-hosted setup requires the same live owner session, target and direct GitHub evidence, consumed with the binding", async () => {
  const { t, organization } = await fixture();
  const server = { hosting: "selfHosted" as const, url: "https://self.example" };
  await t.run(({ db }) => db.patch(organization, { selfHostedRepositoryProofRequired: true, convexServer: server }));
  const named = { sessionToken: "owner", name: "ozyman42", resource: "infrastructureRepository" };
  const reserve = () => t.mutation(internal.organizations.reserveSelfHostedRepositoryProof, {
    ...named, owner: verifiedRepository.owner, repository: verifiedRepository.name,
  });
  const start = (sessionToken: string) => t.action(api.organizations.startSelfHostedRepositoryProof, {
    ...named, sessionToken, owner: verifiedRepository.owner, repository: verifiedRepository.name,
  });
  expect((await start("owner")).status).toBe("refused");
  await expect(start("member")).rejects.toThrow(NOT_THE_OWNER);
  const first = await reserve();
  const second = await reserve();
  const record = (proofId: typeof first.proofId, changes = {}, sessionToken = "owner") =>
    t.mutation(internal.organizations.recordRequiredResource, {
      ...named, sessionToken, verifiedServer: server, repository: verifiedRepository,
      githubProof: { proofId, defaultBranch: "main", authenticatedUserId: "44", collaboratorUserId: "44", permission: "admin", ...changes },
    });
  expect((await record(first.proofId)).status).toBe("refused");
  await expect(record(second.proofId, {}, "member")).rejects.toThrow(NOT_THE_OWNER);
  for (const changes of [{ permission: "write" }, { collaboratorUserId: "45" }, { defaultBranch: "dev" }]) {
    expect((await record((await reserve()).proofId, changes)).status).toBe("refused");
  }
  const expired = await reserve();
  await t.run(({ db }) => db.patch(expired.proofId, { expiresAt: Date.now() - 1 }));
  expect((await record(expired.proofId)).status).toBe("refused");
  const current = await reserve();
  const ownerSessionHash = await sha256Hex("owner");
  await t.run(async ({ db }) => {
    const session = await db.query("sessions").withIndex("by_token_hash", q => q.eq("tokenHash", ownerSessionHash)).unique();
    if (!session) throw new Error("missing fixture session");
    await db.insert("sessions", { accountId: session.accountId, tokenHash: await sha256Hex("second-session"),
      origin: "browser", createdAt: Date.now(), expiresAt: Date.now() + 60_000 });
  });
  expect((await record(current.proofId, {}, "second-session")).status).toBe("refused");
  expect(await t.mutation(internal.organizations.claimSetupPoll, { sessionToken: "second-session", proofId: current.proofId })).toEqual({ status: "refused" });

  await t.run(({ db }) => db.patch(organization, { convexServer: { ...server, url: "https://replacement.example" } }));
  expect((await record(current.proofId)).status).toBe("refused");
  await t.run(({ db }) => db.patch(organization, { selfHostedRepositoryProofRequired: true, convexServer: server }));
  const results = await Promise.all([record(current.proofId), record(current.proofId)]);
  expect(results.map(r => r.status).sort()).toEqual(["recorded", "refused"]);
  expect((await t.run(({ db }) => db.get(organization)))?.convexServer?.codeRepositoryId).toBeDefined();
});

test("direct GitHub proof checks the authenticated login and administrator permission on the immutable target", async () => {
  const { verifyGitHubAdministrator } = await import("../convex/model/requiredResources");
  const user = { login: "octocat", id: 44 };
  const repo = { owner: { login: "org", id: 32 }, name: "infra", id: 47, permissions: { admin: true }, default_branch: "main" };
  const target = { owner: "org", repository: "infra" };
  const verify = (repository = repo, collaboratorId = 44, permission = "admin") =>
    verifyGitHubAdministrator("fixture", target, Object.assign(async (url: RequestInfo | URL) => {
      switch (String(url)) {
        case "https://api.github.com/user": return Response.json(user);
        case "https://api.github.com/repos/org/infra": return Response.json(repository);
        case "https://api.github.com/repos/org/infra/collaborators/octocat/permission":
          return Response.json({ permission, user: { ...user, id: collaboratorId } });
        default: throw new Error("Unexpected endpoint");
      }
    }, { preconnect: fetch.preconnect }));
  expect(await verify()).toMatchObject({ status: "verified", repository: { immutableId: "47", ownerImmutableId: "32" } });
  expect((await verify({ ...repo, name: "renamed" })).status).toBe("refused");
  expect((await verify({ ...repo, permissions: { admin: false } })).status).toBe("refused");
  expect((await verify(repo, 45)).status).toBe("refused");
  expect((await verify(repo, 44, "write")).status).toBe("refused");
});

test.each([
  { cleanup: "recovers", failures: 1, expiresIn: 28800, verifyFails: false, recorded: true },
  { cleanup: "refuses an already invalid proof token", failures: 1, failureStatus: 422, expiresIn: 28800, verifyFails: false, recorded: false },
  { cleanup: "refuses invalid app credentials", failures: 1, failureStatus: 401, expiresIn: 28800, verifyFails: false, recorded: false },
  { cleanup: "exhausts retries", failures: 3, expiresIn: 28800, verifyFails: false, recorded: false },
  { cleanup: "retires a token with no expiry", failures: 0, expiresIn: undefined, verifyFails: false, recorded: false },
  { cleanup: "retires the token after verification fails", failures: 0, expiresIn: 28800, verifyFails: true, recorded: false },
])("private repository proof $cleanup with the dedicated app", async ({ failures, failureStatus = 503, expiresIn, verifyFails, recorded }) => {
  const { t, organization } = await fixture();
  const saved = { id: process.env.GITHUB_SETUP_APP_CLIENT_ID, secret: process.env.GITHUB_SETUP_APP_CLIENT_SECRET, key: process.env.CONNECTION_KEY };
  const original = globalThis.fetch;
  const calls: string[] = [];
  const user = { login: "administrator", id: 44 };
  try {
    process.env.GITHUB_SETUP_APP_CLIENT_ID = "Iv1.fixture";
    process.env.GITHUB_SETUP_APP_CLIENT_SECRET = "fixture-secret";
    process.env.CONNECTION_KEY = "1:" + btoa("x".repeat(32));
    await t.run(({ db }) => db.patch(organization, { selfHostedRepositoryProofRequired: true, convexServer: { hosting: "selfHosted", url: "https://self.example" } }));
    const joined = await t.run(({ db }) => db.insert("codeRepositories", { organizationId: organization,
      repositoryId: "22", repositoryOwnerId: "11", owner: "octo", name: "private" }));
    const target = { organizationId: organization, codeRepositoryId: joined };
    expect((await t.query(internal.organizations.deployTarget, target)).status).toBe("refused");
    expect((await t.mutation(internal.organizations.bindConvexServer, target)).status).toBe("refused");
    let polls = 0;
    let deletions = 0;
    globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push(url);
      if (url === "https://github.com/login/device/code") return Response.json({ device_code: "private_device", user_code: "1234-ABCD",
        verification_uri: "https://github.com/login/device", expires_in: 900, interval: 5 });
      if (url === "https://github.com/login/oauth/access_token") {
        expect(String(init?.body)).toContain("device_code=private_device");
        return Response.json(++polls === 1 ? { error: "slow_down" } : { access_token: "ghu_fixture", expires_in: expiresIn });
      }
      if (url === "https://api.github.com/applications/Iv1.fixture/token") {
        expect(init?.method).toBe("DELETE");
        expect(JSON.parse(String(init?.body))).toEqual({ access_token: "ghu_fixture" });
        return new Response(null, { status: ++deletions <= failures ? failureStatus : 204 });
      }
      expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer ghu_fixture");
      if (url === "https://api.github.com/user") {
        if (verifyFails) throw new Error("private provider detail");
        return Response.json(user);
      }
      if (url === "https://api.github.com/repos/octo/private") return Response.json({
        name: "private", owner: { login: "octo", id: 11 }, id: 22, default_branch: "main", permissions: { admin: true },
      });
      if (url === "https://api.github.com/repos/octo/private/collaborators/administrator/permission") return Response.json({ user, permission: "admin" });
      throw new Error("Unexpected network destination");
    }, { preconnect: original.preconnect });
    const started = await t.action(api.organizations.startSelfHostedRepositoryProof, {
      name: "ozyman42", sessionToken: "owner", resource: "infrastructureRepository", owner: "octo", repository: "private",
    });
    if (started.status !== "started") throw new Error("Expected setup approval");
    expect(JSON.stringify(started)).not.toContain("private_device");
    const { proofId } = started;
    expect(JSON.stringify(await t.run(({ db }) => db.get(proofId)))).not.toContain("private_device");
    const poll = () => t.action(api.organizations.pollSelfHostedRepositoryProof, { sessionToken: "owner", proofId });
    expect(await poll()).toEqual({ status: "pending", intervalMs: 5000 });
    await t.run(({ db }) => db.patch(proofId, { nextPoll: 0 }));
    expect(await poll()).toEqual({ status: "pending", intervalMs: 10000 });
    await t.run(({ db }) => db.patch(proofId, { nextPoll: 0 }));
    const result = await poll();
    expect(result).toEqual(recorded ? { status: "recorded", repository: { owner: "octo", name: "private" } } :
      { status: "refused", reason: "Repository confirmation could not be completed. Start setup again." });
    expect(deletions).toBe(failureStatus === 503 ? Math.min(failures + 1, 3) : 1);
    expect((await poll()).status).toBe("refused");
    expect(calls.at(-1)).toBe("https://api.github.com/applications/Iv1.fixture/token");
    const bound = await t.run(async ({ db }) => {
      const id = (await db.get(organization))?.convexServer?.codeRepositoryId;
      return id ? await db.get(id) : null;
    });
    if (recorded) expect(bound).toMatchObject({ repositoryId: "22", repositoryOwnerId: "11" });
    else expect(bound).toBeNull();
    expect((await t.mutation(internal.organizations.bindConvexServer, target)).status).toBe(recorded ? "allowed" : "refused");
  } finally {
    globalThis.fetch = original;
    for (const [name, value] of Object.entries({ GITHUB_SETUP_APP_CLIENT_ID: saved.id, GITHUB_SETUP_APP_CLIENT_SECRET: saved.secret, CONNECTION_KEY: saved.key })) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});
