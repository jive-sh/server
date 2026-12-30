import { afterEach, describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { makeFunctionReference } from "convex/server";
import { ConvexError } from "convex/values";
import { Option, Schema } from "effect";
import { api, internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import accountKeysSchema from "../convex/components/accountKeys/schema";
import type { DeployingRepository } from "../convex/model/codeRepositories";
import { SHARED_PIPELINE_WORKFLOW_REF } from "../convex/model/connectorPermissions";
import { PENDING_CONNECTION_TTL_MS } from "../convex/model/gitHostConnectors";
import { optionalField } from "../convex/model/optionalField";
import { orgDomainOf, UUID_PATTERN } from "../convex/model/organizationDomain";
import { NOT_SIGNED_IN } from "../convex/model/sessions";
import { sha256Hex, toBase64 } from "../convex/model/tokens";
import schema from "../convex/schema";
import { answerRequests, emptyResponse, fieldsOf, firstOf, present, refusal, rememberVariables } from "./support/calls";

const DEPLOYMENT_URL = "https://ready-owl-74.convex.cloud";
const DEPLOYMENT_NAME = "ready-owl-74";
const TEAM_ID = 551884;
const TEAM_TOKEN = "fake-team-token";
const CONVEX_FAKE = "https://convex-management.example";
const GITHUB_OAUTH_FAKE = "https://github-oauth.example";
const GITHUB_API_FAKE = "https://github-api.example";

const PERSONAL_REPO: DeployingRepository = {
  owner: "alice",
  name: "alice-org",
  immutableId: "1001001",
  ownerImmutableId: "42001",
};

const ORG_REPO: DeployingRepository = {
  owner: "acme-corp",
  name: "acme-jive",
  immutableId: "2002002",
  ownerImmutableId: "84002",
};

const READONLY_REPO: DeployingRepository = {
  owner: "acme-corp",
  name: "readonly-repo",
  immutableId: "3003003",
  ownerImmutableId: "84002",
};

const restores: Array<() => void> = [];

function setEnv(values: Readonly<Record<string, string>>) {
  restores.push(rememberVariables(Object.keys(values)));
  Object.assign(process.env, values);
}

afterEach(() => {
  for (const restore of restores.splice(0).reverse()) restore();
});

const encodeTokenExpiry = Schema.encodeSync(Schema.Struct({ tokenExpiresAt: Schema.OptionFromNullOr(Schema.Number) }));

const StarterManifest = Schema.fromJsonString(
  Schema.Struct({
    name: Schema.String,
    dependencies: Schema.Record(Schema.String, Schema.String),
    scripts: Schema.Record(Schema.String, Schema.String),
    jive: Schema.Struct({
      organization: Schema.Struct({ name: Schema.String }),
    }),
  }),
);

const createUntyped = makeFunctionReference<"action", Record<string, unknown>, unknown>("organizations:create");

function githubOidcIdentity(input: {
  readonly repositoryId: string;
  readonly repositoryOwnerId: string;
  readonly owner: string;
  readonly name: string;
  readonly maybeEnvironment: Option.Option<string>;
  readonly ref: string;
  readonly jobWorkflowRef: string;
}) {
  const slug = `${input.owner}/${input.name}`;
  return {
    issuer: "https://token.actions.githubusercontent.com",
    subject: `repo:${slug}:ref:${input.ref}`,
    repository_id: input.repositoryId,
    repository_owner_id: input.repositoryOwnerId,
    repository: slug,
    workflow_ref: `${slug}/.github/workflows/pipeline.yml@${input.ref}`,
    job_workflow_ref: input.jobWorkflowRef,
    ref: input.ref,
    ref_protected: "false",
    event_name: "push",
    runner_environment: "github-hosted",
    ...optionalField("environment", input.maybeEnvironment),
  };
}

const deployIdentityFor = (repo: DeployingRepository, ref = "refs/heads/main") =>
  githubOidcIdentity({
    repositoryId: repo.immutableId,
    repositoryOwnerId: repo.ownerImmutableId,
    owner: repo.owner,
    name: repo.name,
    maybeEnvironment: Option.some("Production"),
    ref,
    jobWorkflowRef: SHARED_PIPELINE_WORKFLOW_REF,
  });

interface FakeGitHubState {
  devicePollQueue: Array<Record<string, unknown>>;
  revokedTokens: Array<string>;
  requestedPaths: Array<string>;
  existingPackageJson: Option.Option<string>;
  emptyRepo: boolean;
  repoArchived: boolean;
  committedFiles: Array<{ path: string; content: string }>;
  updatedBranchRef: Option.Option<string>;
  initialPutPaths: Array<string>;
  projectsCreated: number;
  deploymentsCreated: number;
}

const TreeCreateBody = Schema.Struct({
  base_tree: Schema.String,
  tree: Schema.Array(Schema.Struct({ path: Schema.String, content: Schema.String })),
});

interface SetupOptions {
  readonly existingPackageJson: Option.Option<string>;
  readonly emptyRepo: boolean;
  readonly repoArchived: boolean;
}

const DEFAULT_SETUP: SetupOptions = {
  existingPackageJson: Option.none(),
  emptyRepo: false,
  repoArchived: false,
};

async function setUp(overrides: SetupOptions = DEFAULT_SETUP) {
  const t = convexTest(schema, {
    "../convex/_generated/api.js": () => import("../convex/_generated/api.js"),
    "../convex/billing.ts": () => import("../convex/billing"),
    "../convex/organizationBuildPlan.ts": () => import("../convex/organizationBuildPlan"),
    "../convex/organizationCreations.ts": () => import("../convex/organizationCreations"),
    "../convex/organizationHandoff.ts": () => import("../convex/organizationHandoff"),
    "../convex/organizations.ts": () => import("../convex/organizations"),
    "../convex/pendingGitHostConnections.ts": () => import("../convex/pendingGitHostConnections"),
    "../convex/pipelineSessions.ts": () => import("../convex/pipelineSessions"),
    "../convex/provision.ts": () => import("../convex/provision"),
    "../convex/sessionSync.ts": () => import("../convex/sessionSync"),
  });
  t.registerComponent("accountKeys", accountKeysSchema, {
    "../accountKeys/_generated/api.ts": () => import("../convex/components/accountKeys/_generated/api"),
    "../accountKeys/convexServer.ts": () => import("../convex/components/accountKeys/convexServer"),
  });

  const now = Date.now();
  const makeAccount = async (name: string, maybeRole: Option.Option<"admin"> = Option.none()) => {
    const tokenHash = await sha256Hex(name);
    return await t.run(async ({ db }) => {
      const accountId = await db.insert("accounts", {
        username: name,
        webAuthnUserId: name,
        createdAt: now,
        ...optionalField("platformRole", maybeRole),
      });
      await db.insert("sessions", { accountId, tokenHash, origin: "browser", createdAt: now, expiresAt: now + 24 * 60 * 60_000 });
      return accountId;
    });
  };
  const ownerId = await makeAccount("alice", Option.some("admin"));
  const otherId = await makeAccount("bob");

  const state: FakeGitHubState = {
    devicePollQueue: [
      { error: "authorization_pending" },
      { error: "slow_down" },
      {
        access_token: "ghu_secret_access_token_12345",
        token_type: "bearer",
        scope: "repo,read:org",
        expires_in: 28800,
        refresh_token: "ghr_secret_refresh_token_67890",
      },
    ],
    revokedTokens: [],
    requestedPaths: [],
    existingPackageJson: overrides.existingPackageJson,
    emptyRepo: overrides.emptyRepo,
    repoArchived: overrides.repoArchived,
    committedFiles: [],
    updatedBranchRef: Option.none(),
    initialPutPaths: [],
    projectsCreated: 0,
    deploymentsCreated: 0,
  };

  let hasProject = false;
  let hasDeployment = false;
  const deployment = { name: DEPLOYMENT_NAME, deploymentType: "prod", deploymentUrl: DEPLOYMENT_URL, kind: "cloud", reference: "production" };

  setEnv({
    CONVEX_TEAM_ACCESS_TOKEN: TEAM_TOKEN,
    CONVEX_TEAM_ID: String(TEAM_ID),
    CONVEX_MANAGEMENT_API_URL: `${CONVEX_FAKE}/v1`,
    GITHUB_OAUTH_URL: GITHUB_OAUTH_FAKE,
    GITHUB_API_URL: GITHUB_API_FAKE,
    CONNECTION_KEY: `1:${btoa(String.fromCharCode(...new Uint8Array(32).fill(7)))}`,
  });

  const personalRepoPayload = {
    id: Number(PERSONAL_REPO.immutableId),
    name: PERSONAL_REPO.name,
    full_name: `${PERSONAL_REPO.owner}/${PERSONAL_REPO.name}`,
    owner: { login: PERSONAL_REPO.owner, id: Number(PERSONAL_REPO.ownerImmutableId), type: "User" },
    visibility: "private",
    default_branch: "main",
    html_url: `https://github.com/${PERSONAL_REPO.owner}/${PERSONAL_REPO.name}`,
    archived: state.repoArchived,
    permissions: { push: true },
  };
  const orgRepoPayload = {
    id: Number(ORG_REPO.immutableId),
    name: ORG_REPO.name,
    full_name: `${ORG_REPO.owner}/${ORG_REPO.name}`,
    owner: { login: ORG_REPO.owner, id: Number(ORG_REPO.ownerImmutableId), type: "Organization" },
    visibility: "public",
    default_branch: "main",
    html_url: `https://github.com/${ORG_REPO.owner}/${ORG_REPO.name}`,
    archived: false,
    permissions: { push: true },
  };
  const readonlyRepoPayload = {
    id: Number(READONLY_REPO.immutableId),
    name: READONLY_REPO.name,
    full_name: `${READONLY_REPO.owner}/${READONLY_REPO.name}`,
    owner: { login: READONLY_REPO.owner, id: Number(READONLY_REPO.ownerImmutableId), type: "Organization" },
    visibility: "public",
    default_branch: "main",
    html_url: `https://github.com/${READONLY_REPO.owner}/${READONLY_REPO.name}`,
    archived: false,
    permissions: { push: false },
  };

  restores.push(
    answerRequests(async (request) => {
      const url = new URL(request.url);
      if (url.origin === GITHUB_OAUTH_FAKE) {
        if (url.pathname === "/login/device/code") {
          return Response.json({
            device_code: "secret_device_code_abc",
            user_code: "ABCD-1234",
            verification_uri: "https://github.com/login/device",
            interval: 5,
            expires_in: 900,
          });
        }
        if (url.pathname === "/login/oauth/access_token") {
          const maybeNext = Option.fromUndefinedOr(state.devicePollQueue.shift());
          return Response.json(Option.getOrElse(maybeNext, () => ({ error: "expired_token" })));
        }
      }
      if (url.origin === GITHUB_API_FAKE) {
        state.requestedPaths.push(`${request.method} ${url.pathname}${url.search}`);
        if (request.method === "DELETE" && url.pathname.startsWith("/applications/")) {
          const body = fieldsOf(await request.json());
          state.revokedTokens.push(String(body["access_token"]));
          return emptyResponse(204);
        }
        if (url.pathname === "/user") return Response.json({ id: Number(PERSONAL_REPO.ownerImmutableId), login: PERSONAL_REPO.owner });
        if (url.pathname === "/user/repos") {
          expect(Option.fromNullOr(url.searchParams.get("affiliation"))).toEqual(Option.some("owner"));
          return Response.json([personalRepoPayload]);
        }
        if (url.pathname === "/user/orgs") return Response.json([{ id: Number(ORG_REPO.ownerImmutableId), login: ORG_REPO.owner }]);
        if (url.pathname === `/orgs/${ORG_REPO.owner}/repos`) return Response.json([orgRepoPayload, readonlyRepoPayload]);
        // Personal account hit on /orgs/alice/repos MUST never happen — fail loudly if called!
        if (url.pathname === `/orgs/${PERSONAL_REPO.owner}/repos`) return emptyResponse(404);

        if (url.pathname === `/repos/${PERSONAL_REPO.owner}/${PERSONAL_REPO.name}`) {
          return Response.json({ ...personalRepoPayload, archived: state.repoArchived });
        }
        if (url.pathname === `/repos/${ORG_REPO.owner}/${ORG_REPO.name}`) return Response.json(orgRepoPayload);
        if (url.pathname === `/repos/${READONLY_REPO.owner}/${READONLY_REPO.name}`) return Response.json(readonlyRepoPayload);

        if (url.pathname.endsWith("/contents/package.json")) {
          if (Option.isNone(state.existingPackageJson)) return emptyResponse(404);
          return Response.json({
            type: "file",
            encoding: "base64",
            content: toBase64(new TextEncoder().encode(state.existingPackageJson.value)),
          });
        }
        if (request.method === "GET" && url.pathname.endsWith("/git/ref/heads/main")) {
          if (state.emptyRepo) return Response.json({ message: "Git Repository is empty." }, { status: 409 });
          return Response.json({ object: { sha: "1111111111111111111111111111111111111111" } });
        }
        if (request.method === "PUT" && url.pathname.includes("/contents/")) {
          state.initialPutPaths.push(url.pathname);
          state.emptyRepo = false;
          return Response.json({ commit: { sha: "2222222222222222222222222222222222222222" } });
        }
        if (request.method === "GET" && url.pathname.includes("/git/commits/")) {
          return Response.json({ sha: "1111111111111111111111111111111111111111", tree: { sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" } });
        }
        if (request.method === "POST" && url.pathname.endsWith("/git/trees")) {
          const decoded = Schema.decodeUnknownSync(TreeCreateBody)(await request.json());
          state.committedFiles = decoded.tree.map(({ path, content }) => ({ path, content }));
          return Response.json({ sha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" });
        }
        if (request.method === "POST" && url.pathname.endsWith("/git/commits")) {
          return Response.json({ sha: "cccccccccccccccccccccccccccccccccccccccc" });
        }
        if (request.method === "PATCH" && url.pathname.endsWith("/git/refs/heads/main")) {
          const body = fieldsOf(await request.json());
          state.updatedBranchRef = Option.some(String(body["sha"]));
          return Response.json({ ref: "refs/heads/main", object: { sha: String(body["sha"]) } });
        }
      }
      if (url.origin === CONVEX_FAKE) {
        if (url.pathname === "/v1/token_details") return Response.json({ type: "teamToken", teamId: TEAM_ID });
        if (url.pathname === `/v1/teams/${TEAM_ID}/projects/jive-server`) return Response.json({ id: 1, slug: "jive-server" });
        if (url.pathname === "/v1/projects/1/list_deployments") {
          return Response.json([
            { name: "adventurous-viper-740", deploymentType: "prod", deploymentUrl: "https://adventurous-viper-740.convex.cloud", kind: "cloud" },
          ]);
        }
        if (url.pathname.startsWith(`/v1/teams/${TEAM_ID}/projects/`)) return hasProject ? Response.json({ id: 2, slug: "alice-org" }) : emptyResponse(404);
        if (url.pathname === `/v1/teams/${TEAM_ID}/create_project`) {
          state.projectsCreated += 1;
          hasProject = true;
          return Response.json({ id: 2, slug: "alice-org" });
        }
        if (url.pathname === "/v1/projects/2/list_deployments") return Response.json(hasDeployment ? [deployment] : []);
        if (url.pathname === "/v1/projects/2/create_deployment") {
          state.deploymentsCreated += 1;
          hasDeployment = true;
          return Response.json(deployment);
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

  const completeDeviceSignIn = async (sessionToken = "alice"): Promise<Id<"pendingGitHostConnections">> => {
    const started = await t.action(api.pendingGitHostConnections.startSignIn, { sessionToken, system: "github" });
    expect(started.status).toBe("waiting");
    if (started.status !== "waiting") throw new Error("expected waiting");
    const poll1 = await t.action(api.pendingGitHostConnections.pollSignIn, { sessionToken, system: "github", requestId: started.requestId });
    expect(poll1.status).toBe("waiting");
    const poll2 = await t.action(api.pendingGitHostConnections.pollSignIn, { sessionToken, system: "github", requestId: started.requestId });
    expect(poll2.status).toBe("waiting");
    if (poll2.status === "waiting" && poll2.step.kind === "device-code") {
      expect(poll2.step.pollAfterMs).toBe(10_000);
    }
    const poll3 = await t.action(api.pendingGitHostConnections.pollSignIn, { sessionToken, system: "github", requestId: started.requestId });
    expect(poll3.status).toBe("completed");
    if (poll3.status !== "completed") throw new Error("expected completed");
    const listed = await t.query(api.pendingGitHostConnections.list, { sessionToken });
    const created = firstOf(listed.filter(({ id }) => id === poll3.step.connectionId));
    return created.id;
  };

  return { t, state, ownerId, otherId, completeDeviceSignIn };
}

describe("pending git-host connector setup, repo listing, starter commit & OIDC handoff", () => {
  test("options, sealed device flow, personal + org repo listing without 404, starter commit, single-use OIDC handoff & markDeployed lifecycle", async () => {
    const { t, state, completeDeviceSignIn } = await setUp();

    // 1. Options list GitHub with standard ConnectDeclaration; dead session refused.
    await expect(t.query(api.pendingGitHostConnections.options, { sessionToken: "dead" })).rejects.toThrow(new ConvexError(NOT_SIGNED_IN));
    const options = await t.query(api.pendingGitHostConnections.options, { sessionToken: "alice" });
    expect(options).toHaveLength(1);
    expect(firstOf(options)).toMatchObject({
      system: "github",
      name: "GitHub",
      packageName: "jive-connector-github",
      mount: "github",
      connect: { inputs: [], steps: [{ kind: "device-code" }, { kind: "done" }] },
      resourcePermissions: expect.arrayContaining([expect.objectContaining({ provider: "git-host", resourceType: "repository" })]),
    });

    // 2. Device flow seals deviceCode & credentials at rest (never plaintext in DB!) with strict 30-minute TTL.
    const started = await t.action(api.pendingGitHostConnections.startSignIn, { sessionToken: "alice", system: "github" });
    expect(started.status).toBe("waiting");
    if (started.status !== "waiting") throw new Error("expected waiting");
    const storedSignIns = await t.run(({ db }) => db.query("pendingGitHostSignIns").withIndex("by_creation_time").take(10));
    expect(JSON.stringify(storedSignIns)).not.toContain("secret_device_code_abc");

    // Advance through pending -> slow_down -> completed.
    expect((await t.action(api.pendingGitHostConnections.pollSignIn, { sessionToken: "alice", system: "github", requestId: started.requestId })).status).toBe(
      "waiting",
    );
    expect((await t.action(api.pendingGitHostConnections.pollSignIn, { sessionToken: "alice", system: "github", requestId: started.requestId })).status).toBe(
      "waiting",
    );
    const completed = await t.action(api.pendingGitHostConnections.pollSignIn, { sessionToken: "alice", system: "github", requestId: started.requestId });
    expect(completed.status).toBe("completed");
    if (completed.status !== "completed") throw new Error("expected completed");
    const alicePending = await t.query(api.pendingGitHostConnections.list, { sessionToken: "alice" });
    expect(alicePending).toHaveLength(1);
    expect(String(firstOf(alicePending).id)).toBe(completed.step.connectionId);
    const pendingConnectionId = firstOf(alicePending).id;

    const storedConnections = await t.run(({ db }) => db.query("pendingGitHostConnections").withIndex("by_creation_time").take(10));
    expect(storedConnections).toHaveLength(1);
    const storedConn = firstOf(storedConnections);
    expect(JSON.stringify(storedConnections)).not.toContain("ghu_secret_access_token_12345");
    expect(JSON.stringify(storedConnections)).not.toContain("ghr_secret_refresh_token_67890");
    expect(storedConn.expiresAt - storedConn.createdAt).toBe(PENDING_CONNECTION_TTL_MS);

    // Other account cannot see, cancel, or list repositories for Alice's pending connection.
    expect(await t.query(api.pendingGitHostConnections.list, { sessionToken: "bob" })).toEqual([]);
    expect(await t.action(api.pendingGitHostConnections.listRepositories, { sessionToken: "bob", pendingConnectionId })).toMatchObject({
      status: "refused",
    });
    expect(await refusal(t.mutation(api.pendingGitHostConnections.cancel, { sessionToken: "bob", pendingConnectionId }))).toContain("unavailable");

    // 3. Repository listing returns BOTH personal repos (/user/repos?affiliation=owner) AND org repos without 404 on personal account.
    const listedAll = await t.action(api.pendingGitHostConnections.listRepositories, { sessionToken: "alice", pendingConnectionId });
    expect(listedAll.status).toBe("ok");
    if (listedAll.status !== "ok") throw new Error("expected ok");
    expect(listedAll.repositories.map((repo) => ({ fullName: repo.fullName, ownerType: repo.ownerType, canPush: repo.canPush }))).toEqual([
      { fullName: "acme-corp/acme-jive", ownerType: "organization", canPush: true },
      { fullName: "acme-corp/readonly-repo", ownerType: "organization", canPush: false },
      { fullName: "alice/alice-org", ownerType: "user", canPush: true },
    ]);
    expect(state.requestedPaths.some((path) => path.includes("/orgs/alice/repos"))).toBe(false);

    // Filtering explicitly by personal login hits /user/repos?affiliation=owner and never 404s.
    const listedPersonal = await t.action(api.pendingGitHostConnections.listRepositories, {
      sessionToken: "alice",
      pendingConnectionId,
      owner: "alice",
    });
    expect(listedPersonal.status).toBe("ok");
    if (listedPersonal.status === "ok") {
      expect(listedPersonal.repositories.map((repo) => repo.fullName)).toEqual(["alice/alice-org"]);
    }
    expect(state.requestedPaths.some((path) => path.includes("/orgs/alice/repos"))).toBe(false);

    // 4. organizations:create commits starter jive-abstract-organization package, binds repo, sets awaitingFirstDeploy: true, and attaches pendingConnection.
    const created = await t.action(api.organizations.create, {
      sessionToken: "alice",
      name: "alice-org",
      convexServer: { hosting: "managed" },
      repository: PERSONAL_REPO,
      pendingConnectionId,
    });
    const createdUuid = Option.getOrThrow(Option.fromUndefinedOr(created.uuid));
    expect(createdUuid).toMatch(UUID_PATTERN);
    expect(created).toEqual({
      name: "alice-org",
      uuid: createdUuid,
      domain: orgDomainOf(createdUuid),
      convexServer: { hosting: "managed", url: DEPLOYMENT_URL },
      repository: { owner: "alice", name: "alice-org" },
      awaitingFirstDeploy: true,
      starterCommitSha: "cccccccccccccccccccccccccccccccccccccccc",
    });
    expect(state.updatedBranchRef).toEqual(Option.some("cccccccccccccccccccccccccccccccccccccccc"));

    // Check the files sent to GitHub, including both connector components.
    const fileMap = new Map(state.committedFiles.map((file) => [file.path, file.content]));
    const fileText = (path: string) => Option.getOrThrow(Option.fromUndefinedOr(fileMap.get(path)));
    const manifestJson = Schema.decodeUnknownSync(StarterManifest)(fileText("package.json"));
    expect(manifestJson.name).toBe("alice-org");
    expect(manifestJson.jive.organization.name).toBe("alice-org");
    expect(Option.fromUndefinedOr(manifestJson.scripts["jive:cicd:build:plan"])).toEqual(Option.some("jive-organization cicd build-plan"));
    expect(Option.fromUndefinedOr(manifestJson.dependencies["jive-abstract-organization"])).toEqual(Option.some("0.86.0"));
    expect(Option.fromUndefinedOr(manifestJson.dependencies["@jive-sh/workflow-platform"])).toEqual(Option.some("^6.0.0"));
    expect(Option.fromUndefinedOr(manifestJson.dependencies["jive-connector-github"])).toEqual(Option.some("0.17.0"));
    expect(Option.fromUndefinedOr(manifestJson.dependencies["jive-connector-convex"])).toEqual(Option.some("0.7.0"));
    expect(fileText("src/convex/installed.ts")).toContain('import { convexIdentity } from "jive-connector-convex"');
    expect(fileText("src/convex/installed.ts")).toContain(
      '{ mount: "backendHostConvex", identity: convexIdentity, requestedResources: true, modelGroups: false, movesFrom: [] }',
    );
    expect(fileText("src/convex/convex.config.ts")).toContain('import backendHostConvex from "jive-connector-convex/convex.config.js"');
    expect(fileText("src/convex/convex.config.ts")).toContain('import backendHostConvexManifest from "jive-connector-convex/package.json"');
    expect(fileText("src/convex/convex.config.ts")).toContain(
      "backendHostConvex: { component: backendHostConvex, manifest: backendHostConvexManifest, env: {} }",
    );
    expect(fileText("src/convex/installed.ts")).toContain("githubIdentity");
    expect(fileText("src/convex/installed.ts")).toContain("modelGroups: false, movesFrom: []");
    expect(fileText("src/convex/convex.config.ts")).toContain("jive-connector-github/convex.config.js");
    expect(fileText("src/convex/convex.config.ts")).toContain("jive-connector-github/package.json");
    expect(fileText("src/convex/convex.config.ts")).toContain("connectorAppEnv(components)");
    expect(fileText("src/convex/connectors.ts")).toContain("pendingGitHostHandoffTarget");
    expect(fileText("src/convex/connectors.ts")).toContain("importPendingHandoff");
    expect(fileText("src/convex/organizationDefinition.ts")).toContain("createOrganization");
    expect(fileText("src/convex/teams.ts")).toContain("teamFunctions");
    expect(fileText("src/convex/teams.ts")).toContain("bootstrapAdmin");
    expect(fileText("src/convex/teams.ts")).toContain("_accountTeams");
    expect(fileText("src/convex/auth.config.ts")).toContain("export default { providers: [] } satisfies AuthConfig;");
    expect(fileText("src/convex/schema.ts")).toContain("teamTables");
    expect(fileText("src/convex/schema.ts")).toContain("sessionSyncTables");
    expect(fileText("src/convex/http.ts")).toContain("installSessionSyncHttp(http, { organization })");
    expect(fileText("src/convex/sessionSync.ts")).toContain("sessionSyncFunctions");
    expect(fileText("src/convex/sessionSync.ts")).toContain("_applyEvent");
    expect(fileText("src/convex/sessionSync.ts")).toContain("_pruneStaleSnapshotSessions");
    expect(fileText("src/convex/sessionSync.ts")).toContain("_resolveSession");
    expect(fileText("src/convex/sessionSync.ts")).toContain("_resolveWorkerSession");
    expect(fileText("src/convex/sessionSync.ts")).toContain("pruneExpired");
    expect(fileText(".github/workflows/pipeline.yml")).toContain("reusable-pipeline.yml@main");

    // Backwards-compatible organizations:requiredResources shim authenticates members and returns [].
    expect(await t.query(api.organizations.requiredResources, { sessionToken: "alice", name: "alice-org" })).toEqual([]);
    await expect(t.query(api.organizations.requiredResources, { sessionToken: "bob", name: "alice-org" })).rejects.toThrow();
    await expect(t.query(api.organizations.requiredResources, { sessionToken: "dead", name: "alice-org" })).rejects.toThrow(new ConvexError(NOT_SIGNED_IN));

    // organizations:list shows awaitingFirstDeploy: true, deployingRepository, uuid & domain.
    expect(await t.query(api.organizations.list, { sessionToken: "alice" })).toEqual([
      {
        name: "alice-org",
        uuid: createdUuid,
        domain: orgDomainOf(createdUuid),
        codeRepositories: [{ owner: "alice", name: "alice-org" }],
        convexServer: { hosting: "managed", url: DEPLOYMENT_URL },
        awaitingFirstDeploy: true,
        deployingRepository: { owner: "alice", name: "alice-org" },
      },
    ]);

    // Attached pending connection cannot be canceled or reused on another org.
    expect(await refusal(t.mutation(api.pendingGitHostConnections.cancel, { sessionToken: "alice", pendingConnectionId }))).toContain("already attached");
    expect(
      await refusal(
        t.action(api.organizations.create, {
          sessionToken: "alice",
          name: "second-org",
          convexServer: { hosting: "selfHosted", url: "https://second.example", adminKey: "k" },
          repository: ORG_REPO,
          pendingConnectionId,
        }),
      ),
    ).toContain("already attached");

    const claimSelf = (sessionToken: string, organizationName = "alice-org") =>
      t.action(api.organizationHandoff.claimConvexSelfConnection, { sessionToken, organizationName });
    // 5a. Person session is refused and leaves the pending connection intact.
    expect(await claimSelf("alice")).toMatchObject({ status: "refused" });
    expect(await t.action(api.organizationHandoff.claimPendingConnection, { sessionToken: "alice", organization: "alice-org" })).toMatchObject({
      status: "refused",
    });
    expect(await t.action(api.organizationHandoff.markDeployed, { sessionToken: "alice", organization: "alice-org" })).toMatchObject({
      status: "refused",
    });

    // 5b. Non-main branch deploy job is refused.
    const branchSignIn = await t.withIdentity(deployIdentityFor(PERSONAL_REPO, "refs/heads/feature")).action(api.pipelineSessions.signIn, {});
    expect(branchSignIn.status).toBe("signedIn");
    if (branchSignIn.status !== "signedIn") throw new Error("expected signedIn");
    expect(await claimSelf(branchSignIn.sessionToken)).toMatchObject({ status: "refused", reason: expect.stringContaining("default branch") });
    expect(
      await t.action(api.organizationHandoff.claimPendingConnection, { sessionToken: branchSignIn.sessionToken, organization: "alice-org" }),
    ).toMatchObject({ status: "refused" });

    // 5c. Sibling repo under the SAME GitHub owner is refused (must be the bound deploying repo!).
    const siblingSignIn = await t
      .withIdentity(
        deployIdentityFor({
          owner: PERSONAL_REPO.owner,
          name: "sibling-repo",
          immutableId: "9999999",
          ownerImmutableId: PERSONAL_REPO.ownerImmutableId,
        }),
      )
      .action(api.pipelineSessions.signIn, {});
    expect(siblingSignIn.status).toBe("signedIn");
    if (siblingSignIn.status !== "signedIn") throw new Error("expected signedIn");
    expect(await claimSelf(siblingSignIn.sessionToken)).toMatchObject({ status: "refused", reason: expect.stringContaining("bound deploying repository") });
    expect(
      await t.action(api.organizationHandoff.claimPendingConnection, { sessionToken: siblingSignIn.sessionToken, organization: "alice-org" }),
    ).toMatchObject({ status: "refused", reason: expect.stringContaining("bound deploying repository") });
    expect(await t.action(api.organizationHandoff.markDeployed, { sessionToken: siblingSignIn.sessionToken, organization: "alice-org" })).toMatchObject({
      status: "refused",
    });

    // 5d. Bound deploying repo OIDC session claiming WRONG org name is refused.
    const deploySignIn = await t.withIdentity(deployIdentityFor(PERSONAL_REPO)).action(api.pipelineSessions.signIn, {});
    expect(deploySignIn.status).toBe("signedIn");
    if (deploySignIn.status !== "signedIn") throw new Error("expected signedIn");
    expect(await claimSelf(deploySignIn.sessionToken, "wrong-org")).toMatchObject({ status: "refused", reason: expect.stringContaining("not authorized") });
    expect(
      await t.action(api.organizationHandoff.claimPendingConnection, { sessionToken: deploySignIn.sessionToken, organization: "wrong-org" }),
    ).toMatchObject({ status: "refused" });

    // 6. Bound deploying repo OIDC session claims the pending connection ONCE, receives opened credential, and deletes it immediately!
    const claimed = await t.action(api.organizationHandoff.claimPendingConnection, {
      sessionToken: deploySignIn.sessionToken,
      organization: "alice-org",
    });
    expect(claimed.status).toBe("claimed");
    if (claimed.status !== "claimed") throw new Error("expected claimed");
    expect(claimed.connection).toMatchObject({
      organization: "alice-org",
      system: "github",
      mount: "github",
      packageName: "jive-connector-github",
      refreshable: true,
      account: { id: PERSONAL_REPO.ownerImmutableId, name: PERSONAL_REPO.owner },
      reach: ["alice"],
    });
    expect(JSON.parse(claimed.connection.credential)).toEqual({
      accessToken: "ghu_secret_access_token_12345",
      refreshToken: "ghr_secret_refresh_token_67890",
      scopes: ["repo", "read:org"],
    });

    // Pending connection row is IMMEDIATELY deleted from DB!
    expect(await t.run(({ db }) => db.query("pendingGitHostConnections").withIndex("by_creation_time").take(10))).toEqual([]);

    // Second claim is refused as already-claimed.
    expect(await t.action(api.organizationHandoff.claimPendingConnection, { sessionToken: deploySignIn.sessionToken, organization: "alice-org" })).toEqual({
      status: "refused",
      reason: "The pending git-host connection for alice-org was already claimed.",
    });

    // 7. Bound deploying repo OIDC session marks first deploy complete; organizations:list updates awaitingFirstDeploy -> false.
    const marked = await t.action(api.organizationHandoff.markDeployed, { sessionToken: deploySignIn.sessionToken, organization: "alice-org" });
    expect(marked).toMatchObject({ status: "recorded", organization: "alice-org", awaitingFirstDeploy: false });
    if (marked.status !== "recorded") throw new Error("expected recorded");
    // Idempotent repeat keeps original firstDeployedAt.
    const markedAgain = await t.action(api.organizationHandoff.markDeployed, { sessionToken: deploySignIn.sessionToken, organization: "alice-org" });
    expect(markedAgain).toEqual(marked);

    expect(await t.query(api.organizations.list, { sessionToken: "alice" })).toEqual([
      {
        name: "alice-org",
        uuid: createdUuid,
        domain: orgDomainOf(createdUuid),
        codeRepositories: [
          { owner: "alice", name: "alice-org" },
          { owner: "alice", name: "sibling-repo" },
        ],
        convexServer: { hosting: "managed", url: DEPLOYMENT_URL },
        awaitingFirstDeploy: false,
        deployingRepository: { owner: "alice", name: "alice-org" },
      },
    ]);

    // Sanity check unused helper doesn't warn.
    expect(typeof completeDeviceSignIn).toBe("function");
  });

  test("empty repository is initialized cleanly before committing starter tree", async () => {
    const { t, state, completeDeviceSignIn } = await setUp({ ...DEFAULT_SETUP, emptyRepo: true });
    const pendingConnectionId = await completeDeviceSignIn("alice");
    const created = await t.action(api.organizations.create, {
      sessionToken: "alice",
      name: "alice-org",
      convexServer: { hosting: "selfHosted", url: "https://alice.example", adminKey: "k" },
      repository: PERSONAL_REPO,
      pendingConnectionId,
    });
    expect(Option.fromUndefinedOr(created.starterCommitSha)).toEqual(Option.some("cccccccccccccccccccccccccccccccccccccccc"));
    expect(state.initialPutPaths).toEqual([`/repos/${PERSONAL_REPO.owner}/${PERSONAL_REPO.name}/contents/README.md`]);
    expect(state.committedFiles.some((file) => file.path === "package.json")).toBe(true);
  });

  test("conflicting package.json, missing push permission, archived repo, or wrong scopes refuse before allocating any org/project", async () => {
    // 1. Conflicting package.json -> refused before Convex project allocation.
    const conflict = await setUp({
      ...DEFAULT_SETUP,
      existingPackageJson: Option.some(JSON.stringify({ name: "existing-app", jive: { organization: { name: "other-org" } } })),
    });
    const conflictConn = await conflict.completeDeviceSignIn("alice");
    expect(
      await refusal(
        conflict.t.action(api.organizations.create, {
          sessionToken: "alice",
          name: "alice-org",
          convexServer: { hosting: "managed" },
          repository: PERSONAL_REPO,
          pendingConnectionId: conflictConn,
        }),
      ),
    ).toContain("already has a conflicting package.json");
    expect(conflict.state.projectsCreated).toBe(0);
    expect(conflict.state.committedFiles).toEqual([]);
    expect(await conflict.t.run(({ db }) => db.query("organizations").withIndex("by_creation_time").take(10))).toEqual([]);

    // 2. Starter-compatible package.json (same org name) -> succeeds without overwriting.
    const compatible = await setUp({
      ...DEFAULT_SETUP,
      existingPackageJson: Option.some(JSON.stringify({ name: "alice-org", jive: { organization: { name: "alice-org" } } })),
    });
    const compatConn = await compatible.completeDeviceSignIn("alice");
    const compatCreated = await compatible.t.action(api.organizations.create, {
      sessionToken: "alice",
      name: "alice-org",
      convexServer: { hosting: "selfHosted", url: "https://alice.example", adminKey: "k" },
      repository: PERSONAL_REPO,
      pendingConnectionId: compatConn,
    });
    expect(Option.fromUndefinedOr(compatCreated.starterCommitSha)).toEqual(Option.none());
    expect(compatible.state.committedFiles).toEqual([]);

    // 3. Read-only repository (permissions.push: false) -> refused before org creation.
    const ro = await setUp();
    const roConn = await ro.completeDeviceSignIn("alice");
    expect(
      await refusal(
        ro.t.action(api.organizations.create, {
          sessionToken: "alice",
          name: "readonly-org",
          convexServer: { hosting: "managed" },
          repository: READONLY_REPO,
          pendingConnectionId: roConn,
        }),
      ),
    ).toContain("does not have push access");
    expect(ro.state.projectsCreated).toBe(0);

    // 4. Archived repository -> refused before org creation.
    const archived = await setUp({ ...DEFAULT_SETUP, repoArchived: true });
    const archivedConn = await archived.completeDeviceSignIn("alice");
    expect(
      await refusal(
        archived.t.action(api.organizations.create, {
          sessionToken: "alice",
          name: "alice-org",
          convexServer: { hosting: "managed" },
          repository: PERSONAL_REPO,
          pendingConnectionId: archivedConn,
        }),
      ),
    ).toContain("archived");
    expect(archived.state.projectsCreated).toBe(0);

    // 5. Wrong OAuth scopes -> token is revoked at GitHub and no pending connection is stored.
    const badScopes = await setUp();
    badScopes.state.devicePollQueue = [{ access_token: "ghu_wrong_scope_tok", token_type: "bearer", scope: "public_repo" }];
    const started = await badScopes.t.action(api.pendingGitHostConnections.startSignIn, { sessionToken: "alice", system: "github" });
    if (started.status !== "waiting") throw new Error("expected waiting");
    const polled = await badScopes.t.action(api.pendingGitHostConnections.pollSignIn, {
      sessionToken: "alice",
      system: "github",
      requestId: started.requestId,
    });
    expect(polled).toMatchObject({ status: "refused", reason: expect.stringContaining("granted scopes") });
    expect(badScopes.state.revokedTokens).toEqual(["ghu_wrong_scope_tok"]);
    expect(await badScopes.t.run(({ db }) => db.query("pendingGitHostConnections").withIndex("by_creation_time").take(10))).toEqual([]);
  });

  test("expired pending connection is refused on create, listRepositories, and OIDC claim (and immediately deleted), and pruneExpired cleans up expired rows", async () => {
    const { t, completeDeviceSignIn } = await setUp();
    const pendingConnectionId = await completeDeviceSignIn("alice");

    // Expire it before org creation -> refused on listRepositories and organizations:create.
    await t.run(({ db }) => db.patch(pendingConnectionId, { expiresAt: Date.now() - 1_000 }));
    expect(await t.action(api.pendingGitHostConnections.listRepositories, { sessionToken: "alice", pendingConnectionId })).toMatchObject({
      status: "refused",
      reason: expect.stringContaining("expired"),
    });
    expect(
      await refusal(
        t.action(api.organizations.create, {
          sessionToken: "alice",
          name: "alice-org",
          convexServer: { hosting: "selfHosted", url: "https://alice.example", adminKey: "k" },
          repository: PERSONAL_REPO,
          pendingConnectionId,
        }),
      ),
    ).toContain("expired");

    // Restore expiry, create org, then expire before OIDC claim -> claim refuses AND deletes row immediately!
    await t.run(({ db }) => db.patch(pendingConnectionId, { expiresAt: Date.now() + 60_000 }));
    await t.action(api.organizations.create, {
      sessionToken: "alice",
      name: "alice-org",
      convexServer: { hosting: "selfHosted", url: "https://alice.example", adminKey: "k" },
      repository: PERSONAL_REPO,
      pendingConnectionId,
    });
    await t.run(({ db }) => db.patch(pendingConnectionId, { expiresAt: Date.now() - 1_000 }));
    const deploySignIn = await t.withIdentity(deployIdentityFor(PERSONAL_REPO)).action(api.pipelineSessions.signIn, {});
    if (deploySignIn.status !== "signedIn") throw new Error("expected signedIn");
    expect(await t.action(api.organizationHandoff.claimPendingConnection, { sessionToken: deploySignIn.sessionToken, organization: "alice-org" })).toEqual({
      status: "refused",
      reason: "The pending git-host connection for alice-org has expired.",
    });
    expect(await t.run(({ db }) => db.query("pendingGitHostConnections").withIndex("by_creation_time").take(10))).toEqual([]);

    // pruneExpired removes expired sign-ins/connections while keeping live ones.
    const alice = await present(
      t.run(({ db }) =>
        db
          .query("accounts")
          .withIndex("by_username", (q) => q.eq("username", "alice"))
          .unique(),
      ),
    );
    const keptId = await t.run(({ db }) =>
      db.insert("pendingGitHostConnections", {
        accountId: alice._id,
        system: "github",
        mount: "github",
        packageName: "jive-connector-github",
        account: { id: "1", name: "alice" },
        sealed: { sealed: "a.b", keyVersion: 1 },
        ...encodeTokenExpiry({ tokenExpiresAt: Option.none() }),
        refreshable: false,
        resources: [],
        createdAt: Date.now(),
        expiresAt: Date.now() + 60_000,
      }),
    );
    await t.run(({ db }) =>
      db.insert("pendingGitHostConnections", {
        accountId: alice._id,
        system: "github",
        mount: "github",
        packageName: "jive-connector-github",
        account: { id: "2", name: "alice" },
        sealed: { sealed: "a.b", keyVersion: 1 },
        ...encodeTokenExpiry({ tokenExpiresAt: Option.none() }),
        refreshable: false,
        resources: [],
        createdAt: Date.now() - 10_000,
        expiresAt: Date.now() - 1_000,
      }),
    );
    expect(await t.mutation(internal.pendingGitHostConnections.pruneExpired, {})).toEqual({ signIns: 0, connections: 1 });
    const remaining = await t.run(({ db }) => db.query("pendingGitHostConnections").withIndex("by_creation_time").take(10));
    expect(remaining.map((row) => row._id)).toEqual([keptId]);
  });

  test("organizations:create refuses omitting repository at runtime so unbound orgs cannot exist", async () => {
    const { t } = await setUp();
    await expect(
      t.action(createUntyped, {
        sessionToken: "alice",
        name: "unbound-org",
        convexServer: { hosting: "selfHosted", url: "https://unbound.example", adminKey: "k" },
      }),
    ).rejects.toThrow();
    expect(await t.run(({ db }) => db.query("organizations").withIndex("by_creation_time").take(10))).toEqual([]);
  });

  test("regression (provision.test.ts:519): descending _scheduled_functions query finds newly scheduled pipelineSessions expiry after >256 earlier jobs", async () => {
    const { t } = await setUp();
    await t.action(api.organizations.create, {
      sessionToken: "alice",
      name: "alice-org",
      convexServer: { hosting: "selfHosted", url: "https://alice.example", adminKey: "k" },
      repository: PERSONAL_REPO,
    });

    // Populate >256 scheduled functions first, reproducing shared local backend state from prior test files.
    await t.run(async ({ scheduler }) => {
      for (let i = 0; i < 265; i += 1) {
        await scheduler.runAfter(60 * 60_000 + i, internal.pendingGitHostConnections.pruneExpired, {});
      }
    });

    const signedIn = await t.withIdentity(deployIdentityFor(PERSONAL_REPO)).action(api.pipelineSessions.signIn, {});
    expect(signedIn.status).toBe("signedIn");
    if (signedIn.status !== "signedIn") throw new Error("expected signedIn");

    const { ascMatch, descMatch } = await t.run(async ({ db }) => {
      const asc = await db.system.query("_scheduled_functions").withIndex("by_creation_time").take(256);
      const desc = await db.system.query("_scheduled_functions").withIndex("by_creation_time").order("desc").take(256);
      return {
        ascMatch: asc.some((job) => job.name.startsWith("pipelineSessions") && job.scheduledTime === signedIn.expiresAt),
        descMatch: desc.some((job) => job.name.startsWith("pipelineSessions") && job.scheduledTime === signedIn.expiresAt),
      };
    });
    // Ascending .take(256) truncates the newest job; descending .order("desc").take(256) always finds it.
    expect(ascMatch).toBe(false);
    expect(descMatch).toBe(true);
  });
});
