import { afterEach, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { defineSchema, queryGeneric } from "convex/server";
import { v } from "convex/values";
import { Effect, Option, Result } from "effect";
import { api } from "../convex/_generated/api";
import { SHARED_PIPELINE_WORKFLOW_REF, authorizeSharedPipelineDeployJob } from "../convex/model/connectorPermissions";
import { CALLBACK_PATH, oauthAuthorization } from "../convex/model/connectorOAuth";
import { validConnectorInputs } from "../convex/model/connectorSignInContract";
import { authorizePipelineIdentity } from "../convex/model/pipelineCaller";
import { sha256Hex } from "../convex/model/tokens";
import schema from "../convex/schema";

/** What a connector's sign-in, its callback and its list of connections accept, one rule at a time. */

const variables = ["JIRA_OAUTH_CLIENT_ID", "JIRA_OAUTH_CLIENT_SECRET", "JIRA_OAUTH_REDIRECT_URI", "CONVEX_SITE_URL"];
const before = Object.fromEntries(Object.entries(process.env).filter(([name]) => variables.includes(name)));
afterEach(() => {
  for (const name of variables) delete process.env[name];
  Object.assign(process.env, before);
});

test("a connector takes exactly the inputs it asks for, each of a sane length", () => {
  const declaration = { inputs: [{ name: "site", input: { _tag: "FreeText" as const } }], steps: [] };
  expect(validConnectorInputs(declaration, { site: "acme" })).toBe(true);
  expect(validConnectorInputs(declaration, { site: "x".repeat(2048) })).toBe(true);
  const wrong: ReadonlyArray<Readonly<Record<string, string>>> = [{}, { site: "acme", more: "input" }, { site: "x".repeat(2049) }];
  for (const values of wrong) expect(validConnectorInputs(declaration, values)).toBe(false);
});

test("a provider's consent page and the callback are https addresses that carry no password", async () => {
  const asked = (authorizationEndpoint: string, siteUrl: string) =>
    oauthAuthorization({
      siteUrl,
      state: "state",
      verifier: "verifier",
      driver: { authorizationEndpoint, clientId: "client", scopes: [], parameters: {} },
    }).then(
      () => "accepted",
      () => "refused",
    );
  expect(await asked("https://provider.example/authorize", "https://jive.convex.site")).toBe("accepted");
  for (const endpoint of ["http://provider.example/authorize", "https://user@provider.example/authorize", "https://user:word@provider.example/authorize"]) {
    expect(await asked(endpoint, "https://jive.convex.site")).toBe("refused");
  }
  expect(await asked("https://provider.example/authorize", "http://jive.convex.site")).toBe("refused");
});

test("Jira signs in only with its secret, and only with this server's own callback address", async () => {
  const t = convexTest(schema, {
    "../convex/_generated/api.js": () => import("../convex/_generated/api.js"),
    "../convex/connections.ts": () => import("../convex/connections"),
    "../convex/connectorSignIns.ts": () => import("../convex/connectorSignIns"),
  });
  const complete = {
    JIRA_OAUTH_CLIENT_ID: "client",
    JIRA_OAUTH_CLIENT_SECRET: "secret",
    CONVEX_SITE_URL: "https://jive.convex.site",
    JIRA_OAUTH_REDIRECT_URI: `https://jive.convex.site${CALLBACK_PATH}`,
  };
  const start = async (environment: Record<string, string>) => {
    for (const name of variables) delete process.env[name];
    Object.assign(process.env, environment);
    return await t.action(api.connections.start, { sessionToken: "unknown", organizationName: "acme", system: "jira", inputs: {} });
  };
  // With everything set the session is asked next, and refused.
  expect(await start(complete)).toMatchObject({ status: "refused", reason: expect.stringContaining("no live session") });
  const { JIRA_OAUTH_CLIENT_SECRET: secret, ...withoutSecret } = complete;
  expect(secret).toBe("secret");
  for (const environment of [withoutSecret, { ...complete, JIRA_OAUTH_REDIRECT_URI: "https://elsewhere.example/callback" }]) {
    expect(await start(environment)).toMatchObject({ status: "refused", reason: "This connector sign-in is unavailable." });
  }
});

test("a callback this server didn't ask for leaves the waiting request as it was", async () => {
  const t = convexTest(schema, {
    "../convex/_generated/api.js": () => import("../convex/_generated/api.js"),
    "../convex/http.ts": () => import("../convex/http"),
    "../convex/connectorSignIns.ts": () => import("../convex/connectorSignIns"),
  });
  const now = Date.now();
  const state = "s".repeat(43);
  const waitingFor = async (named: string) => {
    const stateHash = await sha256Hex(named);
    await t.run(async ({ db }) => {
      const owner = await db.insert("accounts", { username: named.slice(0, 5), webAuthnUserId: named, createdAt: now });
      const session = await db.insert("sessions", { accountId: owner, tokenHash: named, origin: "browser", createdAt: now, expiresAt: now + 60_000 });
      const organization = await db.insert("organizations", { name: `acme-${named.length}` });
      await db.insert("organizationMemberships", { organizationId: organization, accountId: owner, role: "owner" });
      const sealed = { sealed: "a.b", keyVersion: 1 };
      await db.insert("connectorOAuthRequests", {
        requestId: named,
        stateHash,
        owner,
        session,
        organization,
        system: "digitalocean",
        expiresAt: now + 60_000,
        authorization: sealed,
        redirectUri: "https://jive.convex.site",
        inputs: {},
        state: { status: "waiting", verifier: sealed },
      });
    });
  };
  await waitingFor(state);
  await waitingFor("short");
  const states = async () =>
    new Set((await t.run(({ db }) => db.query("connectorOAuthRequests").withIndex("by_creation_time").take(256))).map((row) => row.state.status));
  for (const search of [
    "state=short&error=denied",
    `state=${state}&state=other&error=denied`,
    `state=${state}&code=${"c".repeat(2049)}`,
    `state=${state}&code=`,
    `state=${state}&code=c&error=denied`,
  ]) {
    expect((await t.fetch(`${CALLBACK_PATH}?${search}`)).status).toBe(400);
    expect(await states()).toEqual(new Set(["waiting"]));
  }
  expect((await t.fetch(`${CALLBACK_PATH}?state=${state}&error=denied`)).status).toBe(400);
  expect(await states()).toEqual(new Set(["waiting", "refused"]));
});

test("an expired npm session isn't listed, and recorded packages and repositories show only under a system's sole connection", async () => {
  const t = convexTest(schema, {
    "../convex/_generated/api.js": () => import("../convex/_generated/api.js"),
    "../convex/organizations.ts": () => import("../convex/organizations"),
  });
  const now = Date.now();
  const ids = await t.run(async ({ db }) => {
    const accountId = await db.insert("accounts", { username: "owner", webAuthnUserId: "owner", createdAt: now });
    await db.insert("sessions", { accountId, tokenHash: await sha256Hex("session"), origin: "browser", createdAt: now, expiresAt: now + 60_000 });
    const target = { url: "https://acme.convex.cloud", team: 7 };
    const organization = await db.insert("organizations", { name: "acme", convexServer: { hosting: "managed", ...target } });
    await db.insert("organizationMemberships", { organizationId: organization, accountId, role: "owner" });
    const repository = await db.insert("codeRepositories", {
      organizationId: organization,
      repositoryId: "1",
      repositoryOwnerId: "2",
      owner: "acme",
      name: "site",
    });
    const declared = { name: "source", provider: "git-host", type: "repository" };
    await db.insert("publicPackageNames", {
      name: "jive-agentic-workflow-review",
      kind: "workflow",
      firstSeenAt: 1,
      workflowMetadata: { sampledAt: 1, value: { status: "ready", version: "1.0.0", workflows: [{ name: "review", resources: [declared] }] } },
    });
    const binding = {
      workflow: "review",
      resource: "source",
      provider: "git-host",
      type: "repository",
      connection: "gitHostGithub:gitHostGithub-0",
      instance: repository,
    };
    await db.insert("organizationSnapshots", {
      organizationId: organization,
      workflows: { target, sampledAt: 1, value: { status: "read", workflows: [], resourceBindings: [binding] } },
    });
    return { repository };
  });
  /** By mount: when each of its connections ends, or "never" for one that doesn't. */
  const connections = new Map<string, ReadonlyArray<number | "never">>();
  const kinds = {
    backendHostConvex: "backend-host",
    computeDigitalOcean: "compute",
    domainHostCloudflare: "domain-host",
    gitHostGithub: "git-host",
    packageRegistryNpm: "package-registry",
    taskBoardJira: "task-board",
  };
  const encodeEnd = (end: number | "never") => JSON.parse(end === "never" ? "null" : String(end));
  for (const [mount, provider] of Object.entries(kinds)) {
    const type = mount === "packageRegistryNpm" ? "package" : "repository";
    t.registerComponent(mount, defineSchema({}), {
      "./_generated/api.js": () => Promise.resolve({}),
      "./connection.ts": () =>
        Promise.resolve({
          types: queryGeneric({ args: {}, handler: () => [{ provider, type }] }),
          forOrganization: queryGeneric({
            args: { organization: v.string() },
            handler: () =>
              [...Option.getOrElse(Option.fromNullishOr(connections.get(mount)), () => [])].map((end, index) => ({
                connection: `${mount}-${index}`,
                account: { id: `account-${index}`, name: `Account ${index}` },
                expiresAt: encodeEnd(end),
              })),
          }),
        }),
      "./resource.ts": () =>
        Promise.resolve({ packagesOfCodeRepositories: queryGeneric({ args: { codeRepositoryIds: v.array(v.string()) }, handler: () => [] }) }),
    });
  }
  t.registerComponent("accountKeys", defineSchema({}), {
    "./_generated/api.js": () => Promise.resolve({}),
    "./npmConnection.ts": () =>
      Promise.resolve({ status: queryGeneric({ args: { organizationId: v.string() }, handler: () => ({ hasToken: false, passkeyRegistered: false }) }) }),
  });
  const shown = async (kind: string) => {
    const { categories } = await t.query(api.organizations.connectorGroups, { sessionToken: "session", name: "acme" });
    return categories
      .filter((category) => category.kind === kind)
      .flatMap(({ connectors }) =>
        connectors.flatMap(({ connections: listed }) => listed.map(({ connectionId, resources }) => ({ connectionId, resources: resources.length }))),
      );
  };
  connections.set("packageRegistryNpm", [now - 1]);
  connections.set("gitHostGithub", ["never"]);
  expect(await shown("package-registry")).toEqual([]);
  expect(await shown("git-host")).toEqual([{ connectionId: "gitHostGithub:gitHostGithub-0", resources: 1 }]);
  connections.set("packageRegistryNpm", [now + 60_000]);
  connections.set("gitHostGithub", ["never", "never"]);
  expect(await shown("package-registry")).toEqual([{ connectionId: "packageRegistryNpm:packageRegistryNpm-0", resources: 0 }]);
  expect(await shown("git-host")).toEqual([
    { connectionId: "gitHostGithub:gitHostGithub-0", resources: 0 },
    { connectionId: "gitHostGithub:gitHostGithub-1", resources: 0 },
  ]);

  // A bound repository is shown by its name only when one connection could hold it.
  const boundTo = async () => {
    const { packages } = await t.query(api.organizations.workflowCatalog, { sessionToken: "session", name: "acme" });
    return packages.flatMap(({ workflows }) => workflows.flatMap(({ resources }) => resources.map((resource) => Option.fromNullOr(resource.binding))));
  };
  const bound = { connectionId: "gitHostGithub:gitHostGithub-0", resourceId: ids.repository };
  expect(await boundTo()).toEqual([Option.some({ ...bound, resourceName: ids.repository })]);
  connections.set("gitHostGithub", ["never"]);
  expect(await boundTo()).toEqual([Option.some({ ...bound, resourceName: "acme/site" })]);
});

test("a job is refused for a repository claim that isn't owner/name, and a deploy job for another event, each by its own step", () => {
  const claims = {
    issuer: "https://token.actions.githubusercontent.com",
    repository_id: "1",
    repository_owner_id: "2",
    event_name: "push",
    runner_environment: "github-hosted",
    ref_protected: "true",
    workflow_ref: "acme/site/.github/workflows/pipeline.yml@refs/heads/main",
    job_workflow_ref: SHARED_PIPELINE_WORKFLOW_REF,
    ref: "refs/heads/main",
  };
  const isAllowed = (repository: string) => Result.isSuccess(Effect.runSync(Effect.result(authorizePipelineIdentity({ ...claims, repository }))));
  expect(isAllowed("acme/site")).toBe(true);
  for (const repository of ["acme", "acme/", "/site", "acme/site/more", ""]) expect(isAllowed(repository)).toBe(false);
  // The type names no other event, so the job is read from JSON, as a claim is.
  const jobFrom = (eventName: string) =>
    JSON.parse(JSON.stringify({ ref: "refs/heads/main", refProtected: true, eventName, jobWorkflowRef: SHARED_PIPELINE_WORKFLOW_REF }));
  const mayDeploy = (eventName: string) => Result.isSuccess(Effect.runSync(Effect.result(authorizeSharedPipelineDeployJob(jobFrom(eventName)))));
  expect(mayDeploy("workflow_dispatch")).toBe(true);
  expect(mayDeploy("pull_request")).toBe(false);
});
