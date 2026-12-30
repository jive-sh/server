import { afterEach, describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { ConvexError } from "convex/values";
import { Option, Schema } from "effect";
import { api, components } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import accountKeysSchema from "../convex/components/accountKeys/schema";
import { validateDeployingRepository, type DeployingRepository } from "../convex/model/codeRepositories";
import { SHARED_PIPELINE_WORKFLOW_REF } from "../convex/model/connectorPermissions";
import { CONVEX_DEPLOYMENT_IMPLEMENTATION } from "../convex/model/convexServers";
import { optionalField } from "../convex/model/optionalField";
import { orgDomainOf, UUID_PATTERN } from "../convex/model/organizationDomain";
import { NOT_A_MEMBER } from "../convex/model/organizationMembership";
import { NOT_THE_OWNER } from "../convex/model/organizationOwner";
import { NOT_SIGNED_IN } from "../convex/model/sessions";
import { sha256Hex } from "../convex/model/tokens";
import schema from "../convex/schema";
import { answerRequests, emptyResponse, fieldsOf, firstOf, maybe, present, refusal, rememberVariables } from "./support/calls";

const DEPLOYMENT_URL = "https://aware-ant-64.convex.cloud";
const DEPLOYMENT_NAME = "aware-ant-64";
const TEAM_ID = 551884;
const TEAM_TOKEN = "fake-team-token";
const CONVEX_FAKE = "https://convex-management.example";
const MANAGED_DEPLOY_KEY = "prod:aware-ant-64|fake-minted-key";
const SELF_HOSTED_ADMIN_KEY = "fixture-self-hosted-admin-key";

const OZYMAN42_REPO: DeployingRepository = {
  owner: "ozyman42",
  name: "jive-organization",
  immutableId: "1492064573",
  ownerImmutableId: "5025138",
};

const OTHER_REPO: DeployingRepository = {
  owner: "other-org",
  name: "other-organization",
  immutableId: "9876543210",
  ownerImmutableId: "1112223",
};

const restores: Array<() => void> = [];

function setEnv(values: Readonly<Record<string, string>>) {
  restores.push(rememberVariables(Object.keys(values)));
  Object.assign(process.env, values);
}

afterEach(() => {
  for (const restore of restores.splice(0).reverse()) restore();
});

const decodeKeyRequest = Schema.decodeUnknownSync(Schema.Struct({ allowedActions: Schema.Array(Schema.String), expiresAt: Schema.Number }));

function githubOidcIdentity(input: {
  readonly repositoryId: string;
  readonly repositoryOwnerId: string;
  readonly owner: string;
  readonly name: string;
  readonly maybeEnvironment: Option.Option<string>;
}) {
  const slug = `${input.owner}/${input.name}`;
  const ref = "refs/heads/main";
  return {
    issuer: "https://token.actions.githubusercontent.com",
    subject: `repo:${slug}:ref:${ref}`,
    repository_id: input.repositoryId,
    repository_owner_id: input.repositoryOwnerId,
    repository: slug,
    workflow_ref: `${slug}/.github/workflows/pipeline.yml@${ref}`,
    job_workflow_ref: SHARED_PIPELINE_WORKFLOW_REF,
    ref,
    ref_protected: "false",
    event_name: "push",
    runner_environment: "github-hosted",
    ...optionalField("environment", input.maybeEnvironment),
  };
}

async function setUp(input: { readonly existingProject: boolean } = { existingProject: false }) {
  const t = convexTest(schema, {
    "../convex/_generated/api.js": () => import("../convex/_generated/api.js"),
    "../convex/billing.ts": () => import("../convex/billing"),
    "../convex/organizationBuildPlan.ts": () => import("../convex/organizationBuildPlan"),
    "../convex/organizationCreations.ts": () => import("../convex/organizationCreations"),
    "../convex/organizations.ts": () => import("../convex/organizations"),
    "../convex/pipelineSessions.ts": () => import("../convex/pipelineSessions"),
    "../convex/provision.ts": () => import("../convex/provision"),
  });
  t.registerComponent("accountKeys", accountKeysSchema, {
    "../accountKeys/_generated/api.ts": () => import("../convex/components/accountKeys/_generated/api"),
    "../accountKeys/convexServer.ts": () => import("../convex/components/accountKeys/convexServer"),
  });

  const now = Date.now();
  const makeAccount = async (name: string, maybePlatformRole: Option.Option<"admin"> = Option.none()) => {
    const tokenHash = await sha256Hex(name);
    return await t.run(async ({ db }) => {
      const accountId = await db.insert("accounts", {
        username: name,
        webAuthnUserId: name,
        createdAt: now,
        ...optionalField("platformRole", maybePlatformRole),
      });
      await db.insert("sessions", { accountId, tokenHash, origin: "browser", createdAt: now, expiresAt: now + 60 * 60_000 });
      return accountId;
    });
  };

  const ownerId = await makeAccount("owner", Option.some("admin"));
  const memberId = await makeAccount("member");
  const strangerId = await makeAccount("stranger");

  const writes = { projects: 0, deployments: 0, droplets: 0 };
  const mintedKeys: Array<{ readonly allowedActions: ReadonlyArray<string>; readonly expiresAt: number }> = [];
  let hasProject = input.existingProject;
  let hasDeployment = hasProject;
  const deployment = { name: DEPLOYMENT_NAME, deploymentType: "prod", deploymentUrl: DEPLOYMENT_URL, kind: "cloud", reference: "production" };

  setEnv({
    CONVEX_TEAM_ACCESS_TOKEN: TEAM_TOKEN,
    CONVEX_TEAM_ID: String(TEAM_ID),
    CONVEX_MANAGEMENT_API_URL: `${CONVEX_FAKE}/v1`,
    CONNECTION_KEY: `1:${btoa(String.fromCharCode(...new Uint8Array(32).fill(9)))}`,
  });

  restores.push(
    answerRequests(async (request) => {
      const url = new URL(request.url);
      if (url.origin === CONVEX_FAKE) {
        expect(Option.fromNullOr(request.headers.get("authorization"))).toEqual(Option.some(`Bearer ${TEAM_TOKEN}`));
        if (url.pathname === "/v1/token_details") return Response.json({ type: "teamToken", teamId: TEAM_ID });
        if (url.pathname === `/v1/teams/${TEAM_ID}/projects/jive-server`) return Response.json({ id: 1, slug: "jive-server" });
        if (url.pathname === "/v1/projects/1/list_deployments") {
          return Response.json([
            { name: "adventurous-viper-740", deploymentType: "prod", deploymentUrl: "https://adventurous-viper-740.convex.cloud", kind: "cloud" },
          ]);
        }
        if (url.pathname === `/v1/teams/${TEAM_ID}/projects/ozyman42`) return hasProject ? Response.json({ id: 2, slug: "ozyman42" }) : emptyResponse(404);
        if (url.pathname === `/v1/teams/${TEAM_ID}/create_project`) {
          writes.projects++;
          hasProject = true;
          return Response.json({ id: 2, slug: "ozyman42" });
        }
        if (url.pathname === "/v1/projects/2/list_deployments") return Response.json(hasDeployment ? [deployment] : []);
        if (url.pathname === "/v1/projects/2/create_deployment") {
          writes.deployments++;
          hasDeployment = true;
          return Response.json(deployment);
        }
        if (url.pathname === `/v1/deployments/${DEPLOYMENT_NAME}/create_deploy_key`) {
          mintedKeys.push(decodeKeyRequest(await request.json()));
          return Response.json({ deployKey: MANAGED_DEPLOY_KEY });
        }
      }
      if (url.origin === DEPLOYMENT_URL && url.pathname === "/api/v1/list_usage_limits") return Response.json({ usageLimits: [] });
      if (url.origin === DEPLOYMENT_URL && url.pathname === "/api/v1/create_usage_limit") {
        const body = fieldsOf(await request.json());
        return Response.json({ usageLimit: { id: crypto.randomUUID(), ...body } });
      }
      throw new Error(`Unexpected request ${request.method} ${url.href}`);
    }),
  );

  const rowOf = (name: string) =>
    present(
      t.run(({ db }) =>
        db
          .query("organizations")
          .withIndex("by_name", (q) => q.eq("name", name))
          .unique(),
      ),
    );

  const repositoriesOf = (organizationId: Id<"organizations">) =>
    t.run(({ db }) =>
      db
        .query("codeRepositories")
        .withIndex("by_organization", (q) => q.eq("organizationId", organizationId))
        .take(64),
    );

  return { t, ownerId, memberId, strangerId, writes, mintedKeys, rowOf, repositoriesOf };
}

describe("repo-creates-org: organizations:create with repository", () => {
  test("managed create with bound repository binds codeRepositories, convexServer.codeRepositoryId, and githubOwner without scheduling bootstrap, and all three CI calls succeed with mayManageEnvironment", async () => {
    const { t, writes, mintedKeys, rowOf, repositoriesOf } = await setUp();

    const created = await t.action(api.organizations.create, {
      sessionToken: "owner",
      name: "ozyman42",
      convexServer: { hosting: "managed" },
      repository: OZYMAN42_REPO,
    });
    const createdUuid = Option.getOrThrow(Option.fromUndefinedOr(created.uuid));
    expect(createdUuid).toMatch(UUID_PATTERN);
    expect(created).toEqual({
      name: "ozyman42",
      uuid: createdUuid,
      domain: orgDomainOf(createdUuid),
      convexServer: { hosting: "managed", url: DEPLOYMENT_URL },
      repository: { owner: "ozyman42", name: "jive-organization" },
      awaitingFirstDeploy: true,
    });

    await t.finishAllScheduledFunctions(() => {});
    expect(writes).toEqual({ projects: 1, deployments: 1, droplets: 0 });

    const org = await rowOf("ozyman42");
    const repos = await repositoriesOf(org._id);
    expect(repos).toHaveLength(1);
    const repo = firstOf(repos);
    expect(repo).toMatchObject({
      organizationId: org._id,
      repositoryId: "1492064573",
      repositoryOwnerId: "5025138",
      owner: "ozyman42",
      name: "jive-organization",
    });
    expect(Option.fromUndefinedOr(org.convexServer)).toEqual(
      Option.some({ hosting: "managed", url: DEPLOYMENT_URL, team: TEAM_ID, codeRepositoryId: repo._id }),
    );
    expect(Option.fromUndefinedOr(org.githubOwner)).toEqual(Option.some({ id: "5025138", login: "ozyman42" }));
    expect(Option.fromUndefinedOr(org.templateBootstrap)).toEqual(Option.none());

    const creation = await present(
      t.run(({ db }) =>
        db
          .query("organizationCreations")
          .withIndex("by_name", (q) => q.eq("name", "ozyman42"))
          .unique(),
      ),
    );
    expect(Option.fromUndefinedOr(creation.bootstrapQueued)).toEqual(Option.none());

    // organizations:list exposes awaitingFirstDeploy: true, deployingRepository, uuid, and domain until the first deploy completes.
    const listed = await t.query(api.organizations.list, { sessionToken: "owner" });
    expect(listed).toEqual([
      {
        name: "ozyman42",
        uuid: createdUuid,
        domain: orgDomainOf(createdUuid),
        codeRepositories: [{ owner: "ozyman42", name: "jive-organization" }],
        convexServer: { hosting: "managed", url: DEPLOYMENT_URL },
        awaitingFirstDeploy: true,
        deployingRepository: { owner: "ozyman42", name: "jive-organization" },
      },
    ]);

    // Idempotent retry with the same repository succeeds without re-allocating; retry with another repository is refused.
    expect(
      await t.action(api.organizations.create, {
        sessionToken: "owner",
        name: "ozyman42",
        convexServer: { hosting: "managed" },
        repository: OZYMAN42_REPO,
      }),
    ).toEqual(created);
    expect(writes).toEqual({ projects: 1, deployments: 1, droplets: 0 });
    expect(
      await refusal(
        t.action(api.organizations.create, {
          sessionToken: "owner",
          name: "ozyman42",
          convexServer: { hosting: "managed" },
          repository: OTHER_REPO,
        }),
      ),
    ).toBe("An organization named ozyman42 already exists.");

    // 1. organizationBuildPlan:authenticatedUrl
    const ciIdentity = githubOidcIdentity({
      repositoryId: "1492064573",
      repositoryOwnerId: "5025138",
      owner: "ozyman42",
      name: "jive-organization",
      maybeEnvironment: Option.none(),
    });
    expect(await present(t.withIdentity(ciIdentity).query(api.organizationBuildPlan.authenticatedUrl, { name: "ozyman42" }))).toBe(DEPLOYMENT_URL);

    // 2. pipelineSessions:signIn
    const deployIdentity = githubOidcIdentity({
      repositoryId: "1492064573",
      repositoryOwnerId: "5025138",
      owner: "ozyman42",
      name: "jive-organization",
      maybeEnvironment: Option.some("latest"),
    });
    const signedIn = await t.withIdentity(deployIdentity).action(api.pipelineSessions.signIn, {});
    expect(signedIn.status).toBe("signedIn");
    if (signedIn.status !== "signedIn") throw new Error("expected signedIn");

    // 3. provision convex-deployment with mayManageEnvironment: true
    const provisioned = await t.action(api.provision.default, {
      sessionToken: signedIn.sessionToken,
      kind: "convex-deployment",
      instance: { name: "ozyman42" },
    });
    expect(provisioned).toEqual({
      status: "ready",
      instanceId: org._id,
      instance: { name: "ozyman42" },
      outputs: { hosting: "managed", url: DEPLOYMENT_URL, deployKey: MANAGED_DEPLOY_KEY },
    });
    expect(mintedKeys).toHaveLength(1);
    expect(firstOf(mintedKeys).allowedActions).toContain("deployment:env:write");
  });

  test("self-hosted create with bound repository binds codeRepositories, convexServer.codeRepositoryId, and githubOwner immediately", async () => {
    const { t, rowOf, repositoriesOf } = await setUp();
    const selfUrl = "https://self-hosted.example";

    const created = await t.action(api.organizations.create, {
      sessionToken: "member",
      name: "ozyman42",
      convexServer: { hosting: "selfHosted", url: selfUrl, adminKey: SELF_HOSTED_ADMIN_KEY },
      repository: OZYMAN42_REPO,
    });
    const createdUuid = Option.getOrThrow(Option.fromUndefinedOr(created.uuid));
    expect(createdUuid).toMatch(UUID_PATTERN);
    expect(created).toEqual({
      name: "ozyman42",
      uuid: createdUuid,
      domain: orgDomainOf(createdUuid),
      convexServer: { hosting: "selfHosted", url: selfUrl },
      repository: { owner: "ozyman42", name: "jive-organization" },
      awaitingFirstDeploy: true,
    });

    const org = await rowOf("ozyman42");
    const repo = firstOf(await repositoriesOf(org._id));
    expect(Option.fromUndefinedOr(org.convexServer)).toEqual(Option.some({ hosting: "selfHosted", url: selfUrl, codeRepositoryId: repo._id }));
    expect(Option.fromUndefinedOr(org.githubOwner)).toEqual(Option.some({ id: "5025138", login: "ozyman42" }));

    const deployIdentity = githubOidcIdentity({
      repositoryId: "1492064573",
      repositoryOwnerId: "5025138",
      owner: "ozyman42",
      name: "jive-organization",
      maybeEnvironment: Option.some("latest"),
    });
    expect(await present(t.withIdentity(deployIdentity).query(api.organizationBuildPlan.authenticatedUrl, { name: "ozyman42" }))).toBe(selfUrl);
    const signedIn = await t.withIdentity(deployIdentity).action(api.pipelineSessions.signIn, {});
    expect(signedIn.status).toBe("signedIn");
    if (signedIn.status !== "signedIn") throw new Error("expected signedIn");
    const provisioned = await t.action(api.provision.default, {
      sessionToken: signedIn.sessionToken,
      kind: "convex-deployment",
      instance: { name: "ozyman42" },
    });
    expect(provisioned).toEqual({
      status: "ready",
      instanceId: org._id,
      instance: { name: "ozyman42" },
      outputs: { hosting: "selfHosted", url: selfUrl, adminKey: SELF_HOSTED_ADMIN_KEY },
    });
    const storedKey = await present(t.action(components.accountKeys.convexServer.credential, { organizationId: org._id }));
    expect(storedKey.credential).toBe(SELF_HOSTED_ADMIN_KEY);
  });

  test("managed create refuses invalid or conflicting repositories before reserving or allocating any Convex project", async () => {
    const { t, writes } = await setUp();
    await t.run(async ({ db }) => {
      await db.insert("organizations", { name: "existing-owner", seeded: true, githubOwner: { id: "5025138", login: "ozyman42" } });
    });

    expect(
      await refusal(
        t.action(api.organizations.create, {
          sessionToken: "owner",
          name: "ozyman42",
          convexServer: { hosting: "managed" },
          repository: OZYMAN42_REPO,
        }),
      ),
    ).toBe("ozyman42/jive-organization belongs to another organization.");

    expect(
      await refusal(
        t.action(api.organizations.create, {
          sessionToken: "owner",
          name: "ozyman42",
          convexServer: { hosting: "managed" },
          repository: { ...OTHER_REPO, immutableId: "not-numeric" },
        }),
      ),
    ).toBe("The GitHub repository immutable id must be a positive numeric string.");

    expect(writes).toEqual({ projects: 0, deployments: 0, droplets: 0 });
    expect(await t.run(({ db }) => db.query("organizationCreations").withIndex("by_creation_time").take(10))).toEqual([]);
  });
});

describe("owner-bound repository registration: organizations:bindRepository", () => {
  async function setUpUnboundOzyman42() {
    const env = await setUp({ existingProject: true });
    const { t, ownerId, memberId } = env;
    const organizationId = await t.run(async ({ db }) => {
      const id = await db.insert("organizations", {
        name: "ozyman42",
        convexServer: { hosting: "managed", url: DEPLOYMENT_URL, team: TEAM_ID },
        createdByAccountId: ownerId,
        ownerAccountId: ownerId,
        membershipsInitialized: true,
        templateBootstrap: { status: "submitted", workerId: "organization-bootstrap/old" },
      });
      await db.insert("organizationMemberships", { organizationId: id, accountId: ownerId, role: "owner" });
      await db.insert("organizationMemberships", { organizationId: id, accountId: memberId, role: "member" });
      await db.insert("resourceImplementations", {
        organizationId: id,
        kind: "convex-deployment",
        implementation: CONVEX_DEPLOYMENT_IMPLEMENTATION,
      });
      return id;
    });
    return { ...env, organizationId };
  }

  test("owner binds deploying repository to existing unbound managed org (ozyman42 / aware-ant-64) and all three CI calls succeed with mayManageEnvironment", async () => {
    const { t, organizationId, mintedKeys, rowOf, repositoriesOf } = await setUpUnboundOzyman42();

    const ciIdentity = githubOidcIdentity({
      repositoryId: "1492064573",
      repositoryOwnerId: "5025138",
      owner: "ozyman42",
      name: "jive-organization",
      maybeEnvironment: Option.none(),
    });
    const deployIdentity = githubOidcIdentity({
      repositoryId: "1492064573",
      repositoryOwnerId: "5025138",
      owner: "ozyman42",
      name: "jive-organization",
      maybeEnvironment: Option.some("latest"),
    });

    // Before binding: OIDC calls are refused.
    expect(await maybe(t.withIdentity(ciIdentity).query(api.organizationBuildPlan.authenticatedUrl, { name: "ozyman42" }))).toEqual(Option.none());
    expect(await t.withIdentity(deployIdentity).action(api.pipelineSessions.signIn, {})).toMatchObject({ status: "refused" });

    // Owner binds ozyman42/jive-organization directly.
    const bound = await t.mutation(api.organizations.bindRepository, {
      sessionToken: "owner",
      organization: "ozyman42",
      repository: OZYMAN42_REPO,
    });
    expect(bound).toEqual({ organization: "ozyman42", repository: OZYMAN42_REPO });

    const org = await rowOf("ozyman42");
    const repos = await repositoriesOf(organizationId);
    expect(repos).toHaveLength(1);
    const repo = firstOf(repos);
    expect(Option.fromUndefinedOr(org.convexServer)).toEqual(
      Option.some({ hosting: "managed", url: DEPLOYMENT_URL, team: TEAM_ID, codeRepositoryId: repo._id }),
    );
    expect(Option.fromUndefinedOr(org.githubOwner)).toEqual(Option.some({ id: "5025138", login: "ozyman42" }));

    // 1. organizationBuildPlan:authenticatedUrl
    expect(await present(t.withIdentity(ciIdentity).query(api.organizationBuildPlan.authenticatedUrl, { name: "ozyman42" }))).toBe(DEPLOYMENT_URL);

    // 2. pipelineSessions:signIn
    const signedIn = await t.withIdentity(deployIdentity).action(api.pipelineSessions.signIn, {});
    expect(signedIn.status).toBe("signedIn");
    if (signedIn.status !== "signedIn") throw new Error("expected signedIn");

    // 3. provision convex-deployment with mayManageEnvironment: true
    const provisioned = await t.action(api.provision.default, {
      sessionToken: signedIn.sessionToken,
      kind: "convex-deployment",
      instance: { name: "ozyman42" },
    });
    expect(provisioned).toEqual({
      status: "ready",
      instanceId: organizationId,
      instance: { name: "ozyman42" },
      outputs: { hosting: "managed", url: DEPLOYMENT_URL, deployKey: MANAGED_DEPLOY_KEY },
    });
    expect(mintedKeys).toHaveLength(1);
    expect(firstOf(mintedKeys).allowedActions).toContain("deployment:env:write");
  });

  test("security refusals: non-owner, non-member, unauthenticated, and registered orgs are refused", async () => {
    const { t, ownerId, organizationId, rowOf, repositoriesOf } = await setUpUnboundOzyman42();

    await expect(t.mutation(api.organizations.bindRepository, { sessionToken: "member", organization: "ozyman42", repository: OZYMAN42_REPO })).rejects.toThrow(
      new ConvexError(NOT_THE_OWNER),
    );
    await expect(
      t.mutation(api.organizations.bindRepository, { sessionToken: "stranger", organization: "ozyman42", repository: OZYMAN42_REPO }),
    ).rejects.toThrow(new ConvexError(NOT_A_MEMBER));
    await expect(
      t.mutation(api.organizations.bindRepository, { sessionToken: "owner", organization: "does-not-exist", repository: OZYMAN42_REPO }),
    ).rejects.toThrow(new ConvexError(NOT_A_MEMBER));
    await expect(t.mutation(api.organizations.bindRepository, { sessionToken: "nobody", organization: "ozyman42", repository: OZYMAN42_REPO })).rejects.toThrow(
      new ConvexError(NOT_SIGNED_IN),
    );

    // Registered organizations (jive-sh, open-empires) cannot be rebound.
    await t.run(async ({ db }) => {
      const regId = await db.insert("organizations", {
        name: "open-empires",
        seeded: true,
        convexServer: { hosting: "managed", url: "https://open-empires.convex.cloud", team: TEAM_ID },
      });
      await db.insert("organizationMemberships", { organizationId: regId, accountId: ownerId, role: "owner" });
    });
    expect(
      await refusal(t.mutation(api.organizations.bindRepository, { sessionToken: "owner", organization: "open-empires", repository: OZYMAN42_REPO })),
    ).toBe("open-empires is registered with Jive, so its repositories come from its registration.");

    // Nothing was mutated on ozyman42.
    expect(await repositoriesOf(organizationId)).toEqual([]);
    expect(Option.fromUndefinedOr((await rowOf("ozyman42")).githubOwner)).toEqual(Option.none());
  });

  test("security refusals: already-bound org cannot be overwritten and conflicting repo/owner rows are refused", async () => {
    const { t, organizationId, rowOf, repositoriesOf } = await setUpUnboundOzyman42();

    await t.mutation(api.organizations.bindRepository, { sessionToken: "owner", organization: "ozyman42", repository: OZYMAN42_REPO });
    const originalRepoId = firstOf(await repositoriesOf(organizationId))._id;

    // Attempting to overwrite with another repo OR rebind the same repo is refused.
    for (const candidate of [OTHER_REPO, OZYMAN42_REPO]) {
      expect(await refusal(t.mutation(api.organizations.bindRepository, { sessionToken: "owner", organization: "ozyman42", repository: candidate }))).toBe(
        "ozyman42's Convex server is already bound to a deploying repository.",
      );
    }
    expect(Option.fromUndefinedOr((await rowOf("ozyman42")).convexServer)).toMatchObject(Option.some({ codeRepositoryId: originalRepoId }));
    expect(Option.fromUndefinedOr((await rowOf("ozyman42")).githubOwner)).toEqual(Option.some({ id: "5025138", login: "ozyman42" }));

    // A second unbound org owned by the same account cannot claim a repository or GitHub owner already held by ozyman42.
    await t.run(async ({ db }) => {
      const owner = await present(
        db
          .query("accounts")
          .withIndex("by_username", (q) => q.eq("username", "owner"))
          .unique(),
      );
      const secondId = await db.insert("organizations", {
        name: "second-org",
        convexServer: { hosting: "managed", url: "https://second-org.convex.cloud", team: TEAM_ID },
        createdByAccountId: owner._id,
        ownerAccountId: owner._id,
      });
      await db.insert("organizationMemberships", { organizationId: secondId, accountId: owner._id, role: "owner" });
    });

    // Same repositoryId under a different ownerImmutableId is refused.
    expect(
      await refusal(
        t.mutation(api.organizations.bindRepository, {
          sessionToken: "owner",
          organization: "second-org",
          repository: { ...OTHER_REPO, immutableId: OZYMAN42_REPO.immutableId },
        }),
      ),
    ).toBe("other-org/other-organization belongs to another organization.");

    // Different repositoryId under the same ownerImmutableId (githubOwner already held by ozyman42) is refused.
    expect(
      await refusal(
        t.mutation(api.organizations.bindRepository, {
          sessionToken: "owner",
          organization: "second-org",
          repository: { ...OTHER_REPO, ownerImmutableId: OZYMAN42_REPO.ownerImmutableId },
        }),
      ),
    ).toBe("other-org/other-organization belongs to another organization.");
  });

  test("security refusals: mismatched OIDC repository_id or repository_owner_id are refused for auth/deploy", async () => {
    const { t, mintedKeys } = await setUpUnboundOzyman42();
    await t.mutation(api.organizations.bindRepository, { sessionToken: "owner", organization: "ozyman42", repository: OZYMAN42_REPO });

    // 1. Same repository_id, mismatched repository_owner_id (e.g. transferred repo) -> refused everywhere.
    const wrongOwnerCi = githubOidcIdentity({
      repositoryId: "1492064573",
      repositoryOwnerId: "9999999",
      owner: "attacker",
      name: "jive-organization",
      maybeEnvironment: Option.none(),
    });
    const wrongOwnerDeploy = { ...wrongOwnerCi, environment: "latest" };
    expect(await maybe(t.withIdentity(wrongOwnerCi).query(api.organizationBuildPlan.authenticatedUrl, { name: "ozyman42" }))).toEqual(Option.none());
    expect(await t.withIdentity(wrongOwnerDeploy).action(api.pipelineSessions.signIn, {})).toMatchObject({ status: "refused" });

    // 2. Both repository_id and repository_owner_id mismatched -> refused everywhere.
    const foreignCi = githubOidcIdentity({
      repositoryId: "8888888",
      repositoryOwnerId: "9999999",
      owner: "attacker",
      name: "other",
      maybeEnvironment: Option.none(),
    });
    expect(await maybe(t.withIdentity(foreignCi).query(api.organizationBuildPlan.authenticatedUrl, { name: "ozyman42" }))).toEqual(Option.none());
    expect(await t.withIdentity({ ...foreignCi, environment: "latest" }).action(api.pipelineSessions.signIn, {})).toMatchObject({ status: "refused" });

    // 3. Different repository_id under the SAME GitHub owner: cannot deploy to ozyman42's bound Convex server!
    const siblingDeploy = githubOidcIdentity({
      repositoryId: "7777777",
      repositoryOwnerId: "5025138",
      owner: "ozyman42",
      name: "other-package",
      maybeEnvironment: Option.some("latest"),
    });
    const siblingSession = await t.withIdentity(siblingDeploy).action(api.pipelineSessions.signIn, {});
    expect(siblingSession.status).toBe("signedIn");
    if (siblingSession.status !== "signedIn") throw new Error("expected signedIn");
    const provisioned = await t.action(api.provision.default, {
      sessionToken: siblingSession.sessionToken,
      kind: "convex-deployment",
      instance: { name: "ozyman42" },
    });
    expect(provisioned).toEqual({
      status: "refused",
      reason: "the Convex server of ozyman42 is deployed by ozyman42/jive-organization, which it is bound to",
    });
    expect(mintedKeys).toEqual([]);
  });

  test.each([
    { label: "empty immutableId", repository: { ...OZYMAN42_REPO, immutableId: "" } },
    { label: "zero immutableId", repository: { ...OZYMAN42_REPO, immutableId: "0" } },
    { label: "leading-zero immutableId", repository: { ...OZYMAN42_REPO, immutableId: "01492064573" } },
    { label: "negative immutableId", repository: { ...OZYMAN42_REPO, immutableId: "-1492064573" } },
    { label: "non-numeric immutableId", repository: { ...OZYMAN42_REPO, immutableId: "abc123" } },
    { label: "whitespace immutableId", repository: { ...OZYMAN42_REPO, immutableId: "1492064573 " } },
    { label: "empty ownerImmutableId", repository: { ...OZYMAN42_REPO, ownerImmutableId: "" } },
    { label: "zero ownerImmutableId", repository: { ...OZYMAN42_REPO, ownerImmutableId: "0" } },
    { label: "non-numeric ownerImmutableId", repository: { ...OZYMAN42_REPO, ownerImmutableId: "ozyman42" } },
    { label: "empty owner", repository: { ...OZYMAN42_REPO, owner: "" } },
    { label: "wildcard owner", repository: { ...OZYMAN42_REPO, owner: "*" } },
    { label: "slash in owner", repository: { ...OZYMAN42_REPO, owner: "ozyman42/extra" } },
    { label: "trailing hyphen owner", repository: { ...OZYMAN42_REPO, owner: "ozyman42-" } },
    { label: "empty name", repository: { ...OZYMAN42_REPO, name: "" } },
    { label: "dot name", repository: { ...OZYMAN42_REPO, name: "." } },
    { label: "dotdot name", repository: { ...OZYMAN42_REPO, name: ".." } },
    { label: "slash in name", repository: { ...OZYMAN42_REPO, name: "org/repo" } },
  ])("security refusals: invalid repository ($label) is refused", async ({ repository }) => {
    expect(Option.isSome(validateDeployingRepository(repository))).toBe(true);
    const { t, organizationId, repositoriesOf } = await setUpUnboundOzyman42();
    const reason = await refusal(t.mutation(api.organizations.bindRepository, { sessionToken: "owner", organization: "ozyman42", repository }));
    expect(typeof reason).toBe("string");
    expect(await repositoriesOf(organizationId)).toEqual([]);
  });
});
