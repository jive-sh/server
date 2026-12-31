import { afterEach, beforeEach, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import type { WithoutSystemFields } from "convex/server";
import { api, components, internal } from "../convex/_generated/api";
import type { Doc, Id } from "../convex/_generated/dataModel";
import accountKeysSchema from "../convex/components/accountKeys/schema";
import { createDeployKey, createProject } from "../convex/model/convexManagementApi";
import { CONVEX_DEPLOYMENT_IMPLEMENTATION, mintableDeployment } from "../convex/model/convexServers";
import { insertPipelineSession } from "../convex/model/pipelineSessions";
import { sha256Hex } from "../convex/model/tokens";
import schema from "../convex/schema";
import { Option, Schema } from "effect";
import { answerRequests, lastOf, maybe, present, rememberVariables } from "./support/calls";

/** What a pipeline or a person gets for an organization's server and npm account, one rule at a time. */

const restoreVariables = rememberVariables(["CONNECTION_KEY", "CONVEX_TEAM_ID", "CONVEX_TEAM_ACCESS_TOKEN", "CONVEX_MANAGEMENT_API_URL"]);
const restores: Array<() => void> = [];
beforeEach(() => {
  Object.assign(process.env, {
    CONNECTION_KEY: `1:${btoa("k".repeat(32))}`,
    CONVEX_TEAM_ID: "7",
    CONVEX_TEAM_ACCESS_TOKEN: "team-token",
    CONVEX_MANAGEMENT_API_URL: "https://management.example",
  });
});
afterEach(() => {
  for (const restore of restores.splice(0).reverse()) restore();
  restoreVariables();
});

const SERVER = "https://acme-1.convex.cloud";
const PRODUCTION = { name: "acme-1", deploymentUrl: SERVER, deploymentType: "prod", kind: "cloud" };
const API = { url: "https://management.example", token: "team-token" };

const decodeKeyRequest = Schema.decodeUnknownSync(
  Schema.Struct({ allowedActions: Schema.Array(Schema.String), expiresAt: Schema.OptionFromOptionalKey(Schema.Number) }),
);

/** Convex's Management API with these deployments in the organization's project. Answers the deploy keys asked for. */
function fakeConvex(deployments: ReadonlyArray<typeof PRODUCTION>, meanwhile: () => Promise<unknown> = () => Promise.resolve()) {
  const keys: Array<ReturnType<typeof decodeKeyRequest>> = [];
  restores.push(
    answerRequests(async (request) => {
      const { pathname } = new URL(request.url);
      if (pathname === "/token_details") return Response.json({ type: "teamToken", teamId: 7 });
      if (pathname.endsWith("/create_deploy_key")) {
        expect(request.method).toBe("POST");
        expect(pathname).toBe(`/deployments/${PRODUCTION.name}/create_deploy_key`);
        keys.push(decodeKeyRequest(await request.json()));
        return Response.json({ deployKey: "prod:acme-1|fixture" });
      }
      if (pathname.endsWith("/create_project")) return Response.json({ id: 3, slug: "acme-2" });
      if (pathname.endsWith("/projects/jive-server")) return Response.json({ id: 1, slug: "jive-server" });
      if (pathname.endsWith("/projects/acme")) return Response.json({ id: 2, slug: "acme" });
      if (pathname.startsWith("/projects/1/")) return Response.json([{ ...PRODUCTION, name: "own-1", deploymentUrl: "https://own.convex.cloud" }]);
      await meanwhile();
      return Response.json(deployments);
    }),
  );
  return keys;
}

async function setUp() {
  const t = convexTest(schema, {
    "../convex/_generated/api.js": () => import("../convex/_generated/api.js"),
    "../convex/organizations.ts": () => import("../convex/organizations"),
    "../convex/organizationHandoff.ts": () => import("../convex/organizationHandoff"),
    "../convex/pipelineSessions.ts": () => import("../convex/pipelineSessions"),
    "../convex/provision.ts": () => import("../convex/provision"),
    "../convex/seed.ts": () => import("../convex/seed"),
  });
  t.registerComponent("accountKeys", accountKeysSchema, {
    "../convex/components/accountKeys/_generated/api.ts": () => import("../convex/components/accountKeys/_generated/api"),
    "../convex/components/accountKeys/convexServer.ts": () => import("../convex/components/accountKeys/convexServer"),
    "../convex/components/accountKeys/npmConnection.ts": () => import("../convex/components/accountKeys/npmConnection"),
  });
  const now = Date.now();
  const tokenHash = await sha256Hex("person");
  const ids = await t.run(async ({ db }) => {
    const owner = await db.insert("accounts", { username: "owner", webAuthnUserId: "owner", createdAt: now });
    await db.insert("sessions", { accountId: owner, tokenHash, origin: "browser", createdAt: now, expiresAt: now + 60_000 });
    const organization = await db.insert("organizations", {
      name: "acme",
      membershipsInitialized: true,
      createdByAccountId: owner,
      githubOwner: { id: "2", login: "acme" },
      convexServer: { hosting: "managed", url: SERVER, team: 7 },
    });
    const elsewhere = await db.insert("organizations", { name: "elsewhere", membershipsInitialized: true });
    const membership = await db.insert("organizationMemberships", { organizationId: organization, accountId: owner, role: "owner" });
    await db.insert("resourceImplementations", { organizationId: organization, kind: "convex-deployment", implementation: CONVEX_DEPLOYMENT_IMPLEMENTATION });
    const repositoryOf = (organizationId: typeof organization, repositoryId: string) =>
      db.insert("codeRepositories", { organizationId, repositoryId, repositoryOwnerId: "2", owner: "acme", name: "site" });
    return { owner, organization, membership, repository: await repositoryOf(organization, "1"), another: await repositoryOf(elsewhere, "3") };
  });
  const bindTo = (codeRepositoryId: Id<"codeRepositories">) =>
    t.run(({ db }) => db.patch(ids.organization, { convexServer: { hosting: "managed", url: SERVER, team: 7, codeRepositoryId } }));
  return { t, now, bindTo, ...ids };
}

const JOB = {
  ref: "refs/heads/main",
  refProtected: true,
  eventName: "push" as const,
  jobWorkflowRef: "jive-sh/jive/.github/workflows/reusable-pipeline.yml@refs/heads/main",
};

async function setUpSelfConnection() {
  const setup = await setUp();
  const { t, bindTo, repository } = setup;
  await bindTo(repository);
  const sessionToken = "deploy";
  const tokenHash = await sha256Hex(sessionToken);
  const session = await t.run(({ db }) =>
    insertPipelineSession(db, {
      caller: {
        repositoryId: "1",
        repositoryOwnerId: "2",
        repository: { owner: "acme", name: "site" },
        environment: "latest",
        workflowFile: "pipeline.yml",
        job: JOB,
      },
      tokenHash,
    }),
  );
  if (session.status !== "opened") throw new Error(session.reason);
  const claim = (organizationName = "acme") => t.action(api.organizationHandoff.claimConvexSelfConnection, { sessionToken, organizationName });
  return { ...setup, claim, sessionId: session.sessionId };
}

const selfConnection = {
  status: "claimed" as const,
  mount: "backendHostConvex" as const,
  method: "deployment-key" as const,
  reach: ["acme"],
  requested: [{ provider: "backend-host", resourceType: "server" }],
};

test("the bound job claims a managed deployment key with environment and usage read access and no expiry", async () => {
  const { claim } = await setUpSelfConnection();
  const keys = fakeConvex([PRODUCTION]);
  expect(await claim()).toEqual({
    ...selfConnection,
    blob: JSON.stringify({
      kind: "deployment-key",
      deployKey: "prod:acme-1|fixture",
      serverName: "acme",
      deploymentName: PRODUCTION.name,
      serverUrl: SERVER,
      hosting: "managed",
    }),
  });
  expect(keys).toEqual([
    {
      allowedActions: [
        "deployment:deploy",
        "deployment:functions:runInternalQueries",
        "deployment:functions:runInternalMutations",
        "deployment:functions:runInternalActions",
        "deployment:data:view",
        "deployment:env:view",
        "deployment:usage:view",
      ],
      expiresAt: Option.none(),
    },
  ]);
});

test("the self-hosted connection uses the saved admin key and retains a non-default port without contacting Convex Cloud", async () => {
  const { t, organization, repository, claim } = await setUpSelfConnection();
  const url = "https://convex.example:8443";
  await t.run(({ db }) => db.patch(organization, { convexServer: { hosting: "selfHosted", url, codeRepositoryId: repository } }));
  delete process.env["CONVEX_TEAM_ACCESS_TOKEN"];
  expect(await claim()).toMatchObject({ status: "unavailable" });
  await t.action(components.accountKeys.convexServer.save, { organizationId: organization, credential: "instance|fixture" });
  expect(await claim()).toEqual({
    ...selfConnection,
    blob: JSON.stringify({
      kind: "deployment-key",
      deployKey: "instance|fixture",
      serverName: "acme",
      deploymentName: "convex.example:8443",
      serverUrl: url,
      hosting: "selfHosted",
    }),
  });
});

test("the Jive server project, its deployment under another slug, a different production URL and a different team cannot receive a key", async () => {
  const { t, organization, repository, claim } = await setUpSelfConnection();
  const keys = fakeConvex([{ ...PRODUCTION, name: "own-1" }]);
  expect(await claim()).toMatchObject({ status: "refused", reason: expect.stringContaining("own deployment") });
  const otherKeys = fakeConvex([{ ...PRODUCTION, deploymentUrl: "https://other.convex.cloud" }]);
  expect(await claim()).toMatchObject({ status: "refused", reason: expect.stringContaining("production deployment") });
  await t.run(({ db }) => db.patch(organization, { name: "jive-server" }));
  expect(await claim("jive-server")).toMatchObject({ status: "refused", reason: expect.stringContaining("own project") });
  await t.run(({ db }) => db.patch(organization, { name: "acme", convexServer: { hosting: "managed", url: SERVER, team: 8, codeRepositoryId: repository } }));
  expect(await claim()).toMatchObject({ status: "refused", reason: expect.stringContaining("team") });
  expect([...keys, ...otherKeys]).toEqual([]);
});

test("a missing team token or server leaves the connection unavailable", async () => {
  const { t, organization, claim } = await setUpSelfConnection();
  delete process.env["CONVEX_TEAM_ACCESS_TOKEN"];
  expect(await claim()).toMatchObject({ status: "unavailable", reason: expect.stringContaining("team access token") });
  await t.run(({ db }) => db.replace(organization, { name: "acme", githubOwner: { id: "2", login: "acme" } }));
  expect(await claim()).toMatchObject({ status: "unavailable", reason: expect.stringContaining("no Convex server") });
});

test("the deploy session and immutable owner must still match after Convex deployment discovery", async () => {
  const { t, organization, claim, sessionId } = await setUpSelfConnection();
  const keys = fakeConvex([PRODUCTION], () => t.run(({ db }) => db.patch(organization, { githubOwner: { id: "9", login: "acme" } })));
  expect(await claim()).toMatchObject({ status: "refused" });
  expect(keys).toEqual([]);
  await t.run(({ db }) => db.patch(organization, { githubOwner: { id: "2", login: "acme" } }));
  const expiredKeys = fakeConvex([PRODUCTION], () => t.run(({ db }) => db.patch(sessionId, { expiresAt: 1 })));
  expect(await claim()).toMatchObject({ status: "refused" });
  expect(expiredKeys).toEqual([]);
});

test("a pipeline's session opens nothing once it expired, or when it lacks its job's claims", async () => {
  const { t, now, repository } = await setUp();
  const row = {
    codeRepositoryId: repository,
    repository: { owner: "acme", name: "site" },
    environment: "latest",
    workflowFile: "pipeline.yml",
    createdAt: now,
  };
  const open = async (sessionToken: string, fields: Pick<WithoutSystemFields<Doc<"pipelineSessions">>, "expiresAt" | "job">) => {
    const tokenHash = await sha256Hex(sessionToken);
    await t.run(({ db }) => db.insert("pipelineSessions", { ...row, tokenHash, ...fields }));
    return await maybe(t.query(internal.pipelineSessions.pipeline, { sessionToken }));
  };
  expect(await open("live", { expiresAt: now + 60_000, job: JOB })).toMatchObject(Option.some({ codeRepositoryId: repository, environment: "latest" }));
  expect(await open("expired", { expiresAt: now, job: JOB })).toEqual(Option.none());
  expect(await open("without claims", { expiresAt: now + 60_000 })).toEqual(Option.none());
});

test("a pipeline's repository is found by both of GitHub's ids, so one whose owner changed is another", async () => {
  const { t } = await setUp();
  const signIn = (repositoryOwnerId: string) =>
    t.run(({ db }) =>
      insertPipelineSession(db, {
        caller: {
          repositoryId: "1",
          repositoryOwnerId,
          repository: { owner: "acme", name: "site" },
          environment: "latest",
          workflowFile: "pipeline.yml",
          job: JOB,
        },
        tokenHash: repositoryOwnerId,
      }),
    );
  expect(await signIn("2")).toMatchObject({ status: "opened", joinedOrganization: false });
  expect(await signIn("9")).toMatchObject({ status: "unregistered" });
});

test("a person names a repository by its owner and its name", async () => {
  const { t, repository } = await setUp();
  const callerFor = (owner: string, name: string) =>
    t.mutation(internal.provision.personCaller, { sessionToken: "person", pipeline: { repository: { owner, name } } });
  expect(await callerFor("acme", "site")).toMatchObject({ status: "allowed", codeRepositoryId: repository });
  for (const [owner, name] of [
    ["someone", "site"],
    ["acme", "another"],
  ] as const)
    expect(await callerFor(owner, name)).toMatchObject({ status: "refused" });
});

test("a server is deployed to only for a registered organization, by its own repository, and only the bound one manages its environment", async () => {
  const { t, organization, repository, another, bindTo } = await setUp();
  const target = (codeRepositoryId: typeof repository) => t.query(internal.organizations.deployTarget, { organizationId: organization, codeRepositoryId });
  expect(await target(repository)).toMatchObject({ status: "allowed", mayManageEnvironment: false });
  await bindTo(repository);
  expect(await target(repository)).toMatchObject({ status: "allowed", mayManageEnvironment: true });
  expect(await target(another)).toEqual({ status: "refused", reason: "the repository is not registered to the organization acme" });
  await t.run(({ db }) => db.delete(organization));
  expect(await target(repository)).toEqual({ status: "refused", reason: "the organization is not registered with Jive" });
});

test("a deploy key is only for the recorded production deployment, in a team this server has", async () => {
  const mintable = () => mintableDeployment({ organizationName: "acme", server: { hosting: "managed", url: SERVER, team: 7 } });
  fakeConvex([PRODUCTION]);
  expect(await mintable()).toMatchObject({ status: "mintable" });
  for (const deployments of [[], [{ ...PRODUCTION, deploymentUrl: "https://other.convex.cloud" }], [{ ...PRODUCTION, deploymentType: "dev" }]]) {
    fakeConvex(deployments);
    expect(await mintable()).toMatchObject({ status: "refused", reason: expect.stringContaining("whose production deployment is the one recorded") });
  }
  for (const team of ["", "0", "1.5", "-7", "seven"]) {
    process.env["CONVEX_TEAM_ID"] = team;
    await expect(mintable(), team).rejects.toThrow("its deployment lacks CONVEX_TEAM_ID");
  }
});

test("a new project counts only under the name asked for, and a key changes the environment only when it may", async () => {
  const keys = fakeConvex([PRODUCTION]);
  await expect(createProject(API, { team: 7, slug: "acme" })).rejects.toThrow(`Convex created project "acme" as "acme-2"`);
  for (const mayManageEnvironment of [false, true]) {
    await createDeployKey(API, { purpose: "deploy", deployment: PRODUCTION, name: "key", now: 1, mayManageEnvironment });
    const { expiresAt, allowedActions } = lastOf(keys);
    expect(expiresAt).toEqual(Option.some(3_600_001));
    expect(allowedActions.includes("deployment:env:write")).toBe(mayManageEnvironment);
    expect(allowedActions).not.toContain("deployment:usage:view");
  }
});

test("a person's deploy key manages no environment, and none is made once they stopped owning the organization", async () => {
  const { t, repository, membership, bindTo } = await setUp();
  await bindTo(repository);
  const provision = () =>
    t.action(api.provision.default, {
      sessionToken: "person",
      kind: "convex-deployment",
      instance: { name: "acme" },
      pipeline: { repository: { owner: "acme", name: "site" } },
    });
  const keys = fakeConvex([PRODUCTION]);
  expect(await provision()).toMatchObject({ status: "ready", outputs: { deployKey: "prod:acme-1|fixture" } });
  expect(keys.map(({ allowedActions }) => allowedActions.filter((action) => action.startsWith("deployment:env:")))).toEqual([[]]);
  const afterRevoking = fakeConvex([PRODUCTION], () => t.run(({ db }) => db.patch(membership, { role: "member" })));
  expect(await provision()).toMatchObject({ status: "refused" });
  expect(afterRevoking).toEqual([]);
});

test("a registration never adopts an organization a person created", async () => {
  const { t, owner } = await setUp();
  await t.run(({ db }) => db.insert("organizations", { name: "theirs", seeded: true, createdByAccountId: owner }));
  await expect(t.mutation(internal.seed.organization, { organizationName: "theirs" })).rejects.toThrow(
    "the organization theirs was created by a person, so no registration adopts it",
  );
});

test("an organization's later npm token replaces the first, and one sealed under another key version stays closed", async () => {
  const { t } = await setUp();
  const { npmConnection } = components.accountKeys;
  const read = () => t.action(npmConnection.token, { organizationId: "acme" });
  for (const token of ["first", "second"]) {
    await t.action(npmConnection.save, { organizationId: "acme", token });
    expect(await present(read())).toEqual({ token });
  }
  process.env["CONNECTION_KEY"] = `2:${btoa("k".repeat(32))}`;
  await expect(read()).rejects.toThrow("sealed under CONNECTION_KEY version 1, but the deployment holds version 2");
});
