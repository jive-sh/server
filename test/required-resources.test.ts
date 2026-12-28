import { expect, test } from "bun:test";
import { ConvexError } from "convex/values";
import { convexTest } from "convex-test";
import { api, internal } from "../convex/_generated/api";
import { NOT_A_MEMBER } from "../convex/model/organizationMembership";
import { NOT_THE_OWNER } from "../convex/model/organizationOwner";
import { deployTargetOf } from "../convex/model/deployTarget";
import { verifyRequiredRepository } from "../convex/model/requiredResources";
import { authorizePipelineIdentity } from "../convex/model/pipelineCaller";
import { Effect, Option } from "effect";
import { NOT_SIGNED_IN } from "../convex/model/sessions";
import { sha256Hex } from "../convex/model/tokens";
import schema from "../convex/schema";
import { answerRequests, firstOf, maybe, present, rememberVariables } from "./support/calls";

const modules = {
  "../convex/_generated/api.js": () => import("../convex/_generated/api.js"),
  "../convex/organizations.ts": () => import("../convex/organizations"),
  "../convex/pipelineSessions.ts": () => import("../convex/pipelineSessions"),
};

/** ozyman42/jive-organization, as GitHub names it: repository id 1492064573, owner id 5025138. */
const OZYMAN42_REPOSITORY = {
  id: "ozyman42/jive-organization",
  immutableId: "1492064573",
  ownerImmutableId: "5025138",
  organization: "ozyman42",
  name: "jive-organization",
  visibility: "private",
  defaultBranch: "main",
  protected: true,
  url: "https://github.com/ozyman42/jive-organization",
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
    const other = await db.insert("organizations", {
      name: "elsewhere",
      convexServer: { ...server, url: "https://other.convex.cloud" },
      createdByAccountId: otherOwner,
      ownerAccountId: otherOwner,
    });
    await db.insert("organizationMemberships", { organizationId: organization, accountId: owner, role: "owner" });
    await db.insert("organizationMemberships", { organizationId: organization, accountId: member, role: "member" });
    await db.insert("organizationMemberships", { organizationId: other, accountId: otherOwner, role: "owner" });
    const registered = await db.insert("organizations", {
      name: "open-empires",
      seeded: true,
      convexServer: { ...server, url: "https://open-empires.convex.cloud" },
    });
    await db.insert("organizationMemberships", { organizationId: registered, accountId: owner, role: "owner" });
    return { organization, other, registered };
  });
  const choose = (
    sessionToken: string,
    overrides: { readonly name: string } | { readonly verifiedServer: typeof verifiedServer } | Record<string, never> = {},
  ) =>
    t.mutation(internal.organizations.recordRequiredResource, {
      sessionToken,
      name: "ozyman42",
      resource: "infrastructureRepository",
      verifiedServer,
      repository: verifiedRepository,
      ...overrides,
    });
  return { t, ...rows, choose };
}

const pipelineCaller = (repositoryOwnerId: string = OZYMAN42_REPOSITORY.ownerImmutableId) => ({
  repositoryId: OZYMAN42_REPOSITORY.immutableId,
  repositoryOwnerId,
  repository: { owner: "ozyman42", name: "jive-organization" },
  environment: "latest",
  workflowFile: "pipeline.yml",
  job: { ref: "refs/heads/main", refProtected: false, eventName: "push" as const, jobWorkflowRef: SHARED_PIPELINE },
});

test("an organization requires its infrastructure repository, from its own git host connector", async () => {
  const { t } = await fixture();
  expect(await t.query(api.organizations.requiredResources, { sessionToken: "member", name: "ozyman42" })).toEqual([
    {
      name: "infrastructureRepository",
      provider: "git-host",
      type: "repository",
      label: "Infrastructure repository",
      chosen: false,
    },
  ]);
});

test("self-hosted organization setup keeps its existing flow", async () => {
  const { t, organization } = await fixture();
  await t.run(({ db }) => db.patch(organization, { convexServer: { hosting: "selfHosted", url: "https://self-hosted.example" } }));
  expect(await t.query(api.organizations.requiredResources, { sessionToken: "owner", name: "ozyman42" })).toEqual([]);
});

test("the owner records the verified repository by both of GitHub's ids", async () => {
  const { t, organization, choose } = await fixture();
  expect(await choose("owner")).toEqual({ status: "recorded", repository: { owner: "ozyman42", name: "jive-organization" } });
  const recorded = await t.run(async ({ db }) => {
    const row = await present(
      db
        .query("codeRepositories")
        .withIndex("by_organization", (q) => q.eq("organizationId", organization))
        .unique(),
    );
    return { row, server: Option.getOrThrow(Option.fromNullishOr((await present(db.get(organization))).convexServer)) };
  });
  expect(Option.getOrThrow(Option.fromNullishOr(recorded.row))).toMatchObject({
    repositoryId: "1492064573",
    repositoryOwnerId: "5025138",
    owner: "ozyman42",
    name: "jive-organization",
  });
  expect(Option.getOrThrow(Option.fromNullishOr(Option.getOrThrow(Option.fromNullishOr(recorded.server)).codeRepositoryId))).toBe(
    Option.getOrThrow(Option.fromNullishOr(recorded.row))._id,
  );
  expect(firstOf(await t.query(api.organizations.requiredResources, { sessionToken: "owner", name: "ozyman42" })).chosen).toBe(true);
});

test("choosing the same repository again changes nothing; choosing another is refused", async () => {
  const { t, organization, choose } = await fixture();
  await choose("owner");
  expect(await choose("owner")).toEqual({ status: "recorded", repository: { owner: "ozyman42", name: "jive-organization" } });
  await t.run(async ({ db }) => {
    const chosen = await db
      .query("organizationRequiredResources")
      .withIndex("by_organization_and_name", (q) => q.eq("organizationId", organization))
      .collect();
    expect(chosen).toHaveLength(1);
    await db.patch(firstOf(chosen).codeRepositoryId, { repositoryId: "999" });
  });
  expect(await choose("owner")).toEqual({ status: "refused", reason: "ozyman42's infrastructure repository is already chosen." });
});

test("only the owner may choose: a member, someone outside it and a signed-out caller are refused before anything is read", async () => {
  const { t } = await fixture();
  const choose = (sessionToken: string) =>
    t.action(api.organizations.chooseRequiredResource, {
      sessionToken,
      name: "ozyman42",
      resource: "infrastructureRepository",
      connection: "github:fixture",
      instance: OZYMAN42_REPOSITORY.id,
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
    const codeRepositoryId = await db.insert("codeRepositories", {
      organizationId: organization,
      repositoryId: "7",
      repositoryOwnerId: "5025138",
      owner: "ozyman42",
      name: "older",
    });
    const server = Option.getOrThrow(Option.fromNullishOr((await present(db.get(organization))).convexServer));
    await db.patch(organization, { convexServer: { ...server, codeRepositoryId } });
  });
  expect(await choose("owner")).toEqual({ status: "refused", reason: "ozyman42's Convex server is already deployed by another repository." });
});

test("after the choice, the repository's deploy job signs in by both ids; the same repository id under another owner does not", async () => {
  const { t, organization, choose } = await fixture();
  expect(await t.mutation(internal.pipelineSessions.open, { caller: pipelineCaller(), tokenHash: "before" })).toMatchObject({ status: "unregistered" });
  await choose("owner");
  expect(await t.mutation(internal.pipelineSessions.open, { caller: pipelineCaller(), tokenHash: "after" })).toMatchObject({
    status: "opened",
    joinedOrganization: false,
  });
  expect(await t.mutation(internal.pipelineSessions.open, { caller: pipelineCaller("666"), tokenHash: "transferred" })).toMatchObject({
    status: "unregistered",
  });
  const codeRepositoryId = (
    await present(
      t.run(({ db }) =>
        db
          .query("codeRepositories")
          .withIndex("by_organization", (q) => q.eq("organizationId", organization))
          .unique(),
      ),
    )
  )._id;
  expect(await t.query(internal.organizations.deployTarget, { organizationId: organization, codeRepositoryId })).toMatchObject({
    status: "allowed",
    mayManageEnvironment: true,
  });
});

test("the mutation that records the choice decides the owner again: a member's session is refused there too", async () => {
  const { t } = await fixture();
  await expect(
    t.mutation(internal.organizations.recordRequiredResource, {
      sessionToken: "member",
      name: "ozyman42",
      resource: "infrastructureRepository",
      verifiedServer,
      repository: verifiedRepository,
    }),
  ).rejects.toThrow(new ConvexError(NOT_THE_OWNER));
});

test("a repository whose owner is the GitHub account another organization is bound to is refused, though it has no row yet", async () => {
  const { t, choose } = await fixture();
  await t.run(async ({ db }) => {
    await db.insert("organizations", { name: "owner-bound", seeded: true, githubOwner: { id: "5025138", login: "ozyman42" } });
  });
  expect(await choose("owner")).toEqual({ status: "refused", reason: "ozyman42/jive-organization belongs to another organization." });
});

test("a registered organization (seeded open-empires) can't choose: its registration names its repository, and its server stays bound", async () => {
  const { t, registered, choose } = await fixture();
  expect(await choose("owner", { name: "open-empires" })).toEqual({
    status: "refused",
    reason: "open-empires is registered with Jive, so its repositories come from its registration.",
  });
  expect(
    Option.flatMapNullishOr(
      Option.flatMapNullishOr(await maybe(t.run(({ db }) => db.get(registered))), (found) => found.convexServer),
      (found) => found.codeRepositoryId,
    ),
  ).toEqual(Option.none());
});

test("a chosen repository verifies its owner only where no registration or bound GitHub account decides", async () => {
  const { t, registered } = await fixture();
  const decided = await t.run(async ({ db }) => {
    const repository = await db.insert("codeRepositories", {
      organizationId: registered,
      repositoryId: "1475377365",
      repositoryOwnerId: "999",
      owner: "open-empires",
      name: "open-empires-organization",
    });
    const organization = await present(db.get(registered));
    await db.patch(registered, { convexServer: { ...Option.getOrThrow(Option.fromNullishOr(organization.convexServer)), codeRepositoryId: repository } });
    return deployTargetOf({
      maybeOrganization: Option.fromNullOr(await present(db.get(registered))),
      maybeRepository: Option.fromNullOr(await present(db.get(repository))),
      maybeBoundRepository: Option.fromNullOr(await present(db.get(repository))),
      chosenAsRequired: true,
    });
  });
  expect(decided).toMatchObject({ status: "allowed", mayManageEnvironment: false });
});

test("a pipeline token is read under its issuer's connector's claim names, and an issuer no connector declares is refused", () => {
  const claims = {
    issuer: "https://token.actions.githubusercontent.com",
    repository_id: "1492064573",
    repository_owner_id: "5025138",
    repository: "ozyman42/jive-organization",
    workflow_ref: "ozyman42/jive-organization/.github/workflows/pipeline.yml@refs/heads/main",
    job_workflow_ref: SHARED_PIPELINE,
    ref: "refs/heads/main",
    event_name: "push",
    runner_environment: "github-hosted",
    ref_protected: "false",
    environment: "latest",
  };
  const read = Effect.runSync(Effect.result(authorizePipelineIdentity(claims)));
  expect(read._tag === "Success" ? { id: read.success.repositoryId, owner: read.success.repositoryOwnerId } : read).toEqual({
    id: "1492064573",
    owner: "5025138",
  });
  const other = Effect.runSync(Effect.result(authorizePipelineIdentity({ ...claims, issuer: "https://example.com" })));
  expect(other._tag === "Failure" ? other.failure.reason : other).toBe("the caller's token comes from no git host connector Jive installs");
});

test("a repository verified for a different managed deployment cannot be recorded", async () => {
  const { t, organization, choose } = await fixture();
  expect(await choose("owner", { verifiedServer: { ...verifiedServer, url: "https://different.convex.cloud" } })).toEqual({
    status: "refused",
    reason: "The organization server changed while verifying its repository.",
  });
  expect(
    await t.run(({ db }) =>
      db
        .query("codeRepositories")
        .withIndex("by_organization", (q) => q.eq("organizationId", organization))
        .collect(),
    ),
  ).toEqual([]);
});

test("a self-hosted server cannot vouch for a repository from its own deployment", async () => {
  expect(
    await verifyRequiredRepository({
      organization: "ozyman42",
      server: { hosting: "selfHosted", url: "https://example.invalid" },
      ownerToken: "unused",
      choice: { resource: "infrastructureRepository", connection: "github:fixture", instance: "owner/repo" },
    }),
  ).toEqual({ status: "refused", reason: "A self-hosted server needs independent proof of repository control." });
});

test("Jive verifies the repository at the recorded production deployment without forwarding a team credential", async () => {
  const management = "https://management.example.test";
  const env = {
    CONVEX_TEAM_ID: String(verifiedServer.team),
    CONVEX_TEAM_ACCESS_TOKEN: "fake-team-token",
    CONVEX_MANAGEMENT_API_URL: management,
  };
  const restoreVariables = rememberVariables(Object.keys(env));
  Object.assign(process.env, env);
  const choice = { resource: "infrastructureRepository", connection: "github:fixture", instance: OZYMAN42_REPOSITORY.id };
  const deployments = (name: string, deploymentUrl: string) => [{ name, deploymentUrl, deploymentType: "prod", kind: "cloud" }];
  let checkedChoices = 0;
  const restoreFetch = answerRequests(async (request) => {
    const url = new URL(request.url);
    if (url.origin === management) {
      expect(Option.fromNullOr(request.headers.get("authorization"))).toEqual(Option.some("Bearer fake-team-token"));
      switch (url.pathname) {
        case "/teams/551884/projects/ozyman42":
          return Response.json({ id: 1, slug: "ozyman42" });
        case "/teams/551884/projects/jive-server":
          return Response.json({ id: 2, slug: "jive-server" });
        case "/projects/1/list_deployments":
          return Response.json(deployments("aware-ant-64", verifiedServer.url));
        case "/projects/2/list_deployments":
          return Response.json(deployments("central-deployment", "https://central-deployment.convex.cloud"));
      }
    }
    if (url.href !== `${verifiedServer.url}/api/action`) throw new Error("Unexpected test request");
    expect(request.redirect).toBe("error");
    expect(Option.fromNullOr(request.headers.get("authorization"))).toEqual(Option.none());
    expect(await request.json()).toEqual({
      path: "connectors:verifyRepositoryChoice",
      args: { ...choice, sessionToken: "fake-owner-token" },
      format: "json",
    });
    checkedChoices++;
    return Response.json({ status: "success", value: { status: "verified", repository: verifiedRepository } });
  });
  try {
    expect(await verifyRequiredRepository({ organization: "ozyman42", server: verifiedServer, ownerToken: "fake-owner-token", choice })).toEqual({
      status: "verified",
      repository: verifiedRepository,
    });
    expect(
      await verifyRequiredRepository({
        organization: "ozyman42",
        server: { ...verifiedServer, url: "https://different.convex.cloud" },
        ownerToken: "fake-owner-token",
        choice,
      }),
    ).toMatchObject({ status: "refused" });
    expect(checkedChoices).toBe(1);
  } finally {
    restoreFetch();
    restoreVariables();
  }
});
