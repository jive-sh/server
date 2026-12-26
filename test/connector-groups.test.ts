import { expect, test } from "bun:test";
import { actionGeneric, defineSchema, makeFunctionReference, queryGeneric } from "convex/server";
import { v, type Infer } from "convex/values";
import { convexTest } from "convex-test";
import { api, components, internal } from "../convex/_generated/api";
import { NOT_A_MEMBER } from "../convex/model/organizationMembership";
import { NOT_SIGNED_IN } from "../convex/model/sessions";
import { sha256Hex } from "../convex/model/tokens";
import type { workflowCatalog } from "../convex/model/workflowCatalog";
import schema from "../convex/schema";
import digitalOceanSchema from "../node_modules/jive-connector-digitalocean/dist/component/schema";
import jiraSchema from "../node_modules/jive-connector-jira/dist/component/schema";
import { firstOf, present, refusal, rememberVariables, withNulls } from "./support/calls";
import { Array as Arr, Option } from "effect";

const modules = {
  "../convex/_generated/api.js": () => import("../convex/_generated/api.js"),
  "../convex/organizations.ts": () => import("../convex/organizations"),
  "../convex/connections.ts": () => import("../convex/connections"),
  "../convex/connectorSignIns.ts": () => import("../convex/connectorSignIns"),
};
const fakeComponent = defineSchema({});
const orgArg = { organization: v.string() };
const ambiguousConnection = { status: "refused", reason: "more than one connection is available; select a connection" } as const;

/** What the fake connectors say: what GitHub's provides, and whether npm is connected, and through the older path. */
const USUAL = { provider: "git-host", npm: false, legacyNpm: true };

async function fixture({ provider, npm, legacyNpm } = USUAL) {
  const t = convexTest(schema, modules);
  const result = await t.run(async ({ db }) => {
    const name = "test-organization";
    const organization = await db.insert("organizations", { name, seeded: true, githubOwner: { id: "10", login: "from-organization" } });
    const outside = await db.insert("organizations", { name: "outside", seeded: true });
    const createdAt = Date.now();
    const makeUser = async (sessionToken: string) => {
      const accountId = await db.insert("accounts", { username: sessionToken, webAuthnUserId: sessionToken, createdAt });
      await db.insert("sessions", { accountId, tokenHash: await sha256Hex(sessionToken), origin: "browser", createdAt, expiresAt: createdAt + 24 * 3600_000 });
      return { accountId, sessionToken };
    };
    const owner = await makeUser("owner");
    const member = await makeUser("member");
    const stranger = await makeUser("stranger");
    await db.insert("organizationMemberships", { organizationId: organization, accountId: owner.accountId, role: "owner" });
    await db.insert("organizationMemberships", { organizationId: organization, accountId: member.accountId, role: "member" });
    await db.insert("organizationMemberships", { organizationId: outside, accountId: stranger.accountId, role: "owner" });
    await db.insert("codeRepositories", { organizationId: organization, repositoryId: "11", repositoryOwnerId: "10", owner: "my-owner", name: "my-code" });
    await db.insert("codeRepositories", { organizationId: outside, repositoryId: "21", repositoryOwnerId: "20", owner: "other", name: "other-code" });
    await db.insert("publicPackageNames", { name: "jive-abstract-connector-moon-base", kind: "abstraction", firstSeenAt: createdAt });
    return { name, organization, outside, owner, member, stranger };
  });
  const requestedOrganizations = new Set<string>();
  let cloudflareAuthorized = false;
  let npmAuthorized = false;
  const computeConsents: Array<{ organization: string; reach: string[]; blob: string; requested: Array<{ provider: string; resourceType: string }> }> = [];
  const cloudflareRequest = () => ({
    status: "started" as const,
    requestId: "cloudflare-request",
    userCode: "DISPLAY-ONLY",
    verificationUrl: "https://dash.cloudflare.com/",
    verificationUrlComplete: "https://dash.cloudflare.com/?user_code=DISPLAY-ONLY",
    expiresAt: Date.now() + 60_000,
    pollAfterMs: 5000,
  });
  const npmRequest = () => ({
    status: "started" as const,
    requestId: "npm-request",
    userCode: "",
    verificationUrl: "https://www.npmjs.com/",
    verificationUrlComplete: "https://www.npmjs.com/login?next=fixture",
    expiresAt: Date.now() + 60_000,
    pollAfterMs: 5000,
  });
  const register = (mount: string, provider: string, type: string, maybeAccount: Option.Option<string>) => {
    t.registerComponent(mount, fakeComponent, {
      "./_generated/api.js": () => Promise.resolve({}),
      "./connection.ts": async () => ({
        types: queryGeneric({ args: {}, handler: () => [{ provider, type, permissions: ["read"] }] }),
        ofOrganization: queryGeneric({ args: orgArg, handler: () => ambiguousConnection }),
        connect: actionGeneric({
          args: { ...orgArg, reach: v.array(v.string()), blob: v.string(), requested: v.array(v.object({ provider: v.string(), resourceType: v.string() })) },
          handler: (_ctx, args) => {
            if (mount !== "computeDigitalOcean") throw new Error("unexpected OAuth exchange");
            computeConsents.push(args);
            return { status: "connected", connection: "compute-connection", account: { id: "team", name: "DigitalOcean team" } };
          },
        }),
        forOrganization: queryGeneric({
          args: orgArg,
          handler: (_ctx, { organization }) => {
            requestedOrganizations.add(organization);
            return Option.toArray(Option.filter(maybeAccount, () => organization === result.organization)).map((account) => ({
              connection: mount + "-connection",
              account: { name: account, id: "one-account" },
              ...withNulls({ expiresAt: Option.none() }),
            }));
          },
        }),
      }),
      "./deviceSignIn.ts": async () => ({
        start: actionGeneric({
          args: { ...orgArg, owner: v.string(), requested: v.array(v.object({ provider: v.string(), resourceType: v.string() })) },
          handler: mount === "packageRegistryNpm" ? npmRequest : cloudflareRequest,
        }),
        present: queryGeneric({
          args: { ...orgArg, owner: v.string(), requestId: v.string() },
          handler: (_ctx, { organization, requestId }) => {
            if (organization !== result.organization) return;
            const request = mount === "packageRegistryNpm" ? npmRequest() : cloudflareRequest();
            if (request.requestId !== requestId) return;
            return request;
          },
        }),
        poll: actionGeneric({
          args: { ...orgArg, owner: v.string(), requestId: v.string(), uses: v.array(v.object({ organization: v.string(), reach: v.array(v.string()) })) },
          handler: (_ctx, { organization, uses }) => {
            expect(organization).toBe(result.organization);
            expect(uses).toEqual([{ organization, reach: ["*"] }]);
            if (mount === "packageRegistryNpm") {
              return npmAuthorized ? { status: "connected", account: "npm owner", connectionId: "npm-connection" } : { status: "pending", pollAfterMs: 7000 };
            }
            return cloudflareAuthorized
              ? { status: "connected", account: "Cloudflare owner", connectionId: "cloudflare-connection" }
              : { status: "pending", pollAfterMs: 7000 };
          },
        }),
      }),
      "./resource.ts": async () => ({
        packagesOfCodeRepositories: queryGeneric({
          args: { codeRepositoryIds: v.array(v.string()) },
          handler: (_ctx, { codeRepositoryIds }) =>
            codeRepositoryIds.length === 0
              ? []
              : [
                  { packageName: "our-package", codeRepositoryId: firstOf(codeRepositoryIds), lastProvisionedAt: 1 },
                  { packageName: "other-package", codeRepositoryId: "unrequested-repository", lastProvisionedAt: 1 },
                ],
        }),
      }),
    });
  };
  register("backendHostConvex", "backend-host", "server", Option.none());
  register("computeDigitalOcean", "compute", "worker", Option.none());
  register("domainHostCloudflare", "domain-host", "zone", Option.none());
  register("gitHostGithub", provider, "repository", Option.some("real-account"));
  register("packageRegistryNpm", "package-registry", "package", npm ? Option.some("npm-account") : Option.none());
  t.registerComponent("taskBoardJira", jiraSchema, {
    "./_generated/api.ts": () => import("../node_modules/jive-connector-jira/dist/component/_generated/api"),
    "./connection.ts": () => import("../node_modules/jive-connector-jira/dist/component/connection"),
  });
  t.registerComponent("accountKeys", fakeComponent, {
    "./_generated/api.js": () => Promise.resolve({}),
    "./npmConnection.ts": async () => ({
      status: queryGeneric({
        args: { organizationId: v.string() },
        handler: (_ctx, { organizationId }) => ({ hasToken: legacyNpm && organizationId === result.organization, passkeyRegistered: false }),
      }),
    }),
  });
  const read = (sessionToken: string, name = result.name) => t.query(api.organizations.connectorGroups, { sessionToken, name });
  return {
    t,
    read,
    requestedOrganizations,
    authorizeCloudflare: () => {
      cloudflareAuthorized = true;
    },
    authorizeNpm: () => {
      npmAuthorized = true;
    },
    computeConsents,
    ...result,
  };
}

test("membership is checked before looking at mounting or connections, and only owners connect", async () => {
  const { t, read, name, owner, stranger, member, requestedOrganizations } = await fixture();
  expect(await refusal(read("unknown"))).toBe(NOT_SIGNED_IN);
  expect(await refusal(read(stranger.sessionToken))).toBe(NOT_A_MEMBER);
  expect(await refusal(read(member.sessionToken, "outside"))).toBe(NOT_A_MEMBER);
  expect(requestedOrganizations.size).toBe(0);
  expect((await read(owner.sessionToken)).canConnect).toBe(true);
  expect((await read(member.sessionToken)).canConnect).toBe(false);
  expect((await t.action(api.connections.start, { sessionToken: member.sessionToken, organizationName: name, system: "github", inputs: {} })).status).toBe(
    "refused",
  );
});

test("connectors use their declared provider, the real account name and only the member's resources", async () => {
  const { read, member, organization, requestedOrganizations } = await fixture({ ...USUAL, provider: "new-provider" });
  const result = await read(member.sessionToken);
  expect(result.categories.map(({ kind }) => kind)).toEqual(["backend-host", "compute", "domain-host", "new-provider", "package-registry", "task-board"]);
  const provider = Option.getOrThrow(Arr.findFirst(result.categories, ({ kind }) => kind === "new-provider"));
  expect(provider).toMatchObject({ kind: "new-provider", name: "New provider" });
  expect(provider).not.toHaveProperty("packageName");
  const git = Option.getOrThrow(Arr.findFirst(result.categories, ({ kind }) => kind === "new-provider")).connectors;
  expect(git).toMatchObject([
    {
      system: "github",
      name: "GitHub",
      connectHosts: expect.arrayContaining(["app"]),
      resourceTypes: ["repository"],
      connections: [{ accountName: "real-account", resources: [{ type: "repository", name: "my-owner/my-code" }] }],
    },
  ]);
  expect(requestedOrganizations).toEqual(new Set([organization]));
  const pkg = Option.getOrThrow(Arr.findFirst(result.categories, ({ kind }) => kind === "package-registry")).connectors;
  expect(pkg).toMatchObject([
    {
      system: "npm",
      connectHosts: [],
      connections: [withNulls({ accountName: Option.none(), resources: Option.some([{ type: "package", name: "our-package" }]) })],
    },
  ]);
  expect(JSON.stringify(result)).not.toContain("other-code");
  expect(JSON.stringify(result)).not.toContain("other-package");
});

test("a disconnect without a selected connection preserves the connector's ambiguity refusal", async () => {
  const { t, name, owner } = await fixture();
  expect(
    await t.action(api.connections.disconnect, {
      sessionToken: owner.sessionToken,
      organizationName: name,
      system: "github",
    }),
  ).toEqual(ambiguousConnection);
});

test("two mounts of the same system and account give one entry and the real name takes precedence", async () => {
  const { read, member } = await fixture({ ...USUAL, npm: true });
  const groups = await read(member.sessionToken);
  expect(Option.getOrThrow(Arr.findFirst(groups.categories, ({ kind }) => kind === "package-registry")).connectors).toMatchObject([
    { system: "npm", connections: [{ connectionId: "packageRegistryNpm:packageRegistryNpm-connection", accountName: "npm-account" }] },
  ]);
});

test("Jira stays in the catalog while its server OAuth client is unconfigured", async () => {
  const { read, owner, member } = await fixture();
  const groups = await read(owner.sessionToken);
  expect(groups.canConnect).toBe(true);
  expect<unknown>(Option.getOrThrow(Arr.findFirst(groups.categories, ({ kind }) => kind === "task-board")).connectors).toEqual([
    { system: "jira", name: "Jira", connectHosts: [], ...withNulls({ connect: Option.none() }), resourceTypes: ["board", "task"], connections: [] },
  ]);
  expect((await read(member.sessionToken)).canConnect).toBe(false);
});

test("the installed Cloudflare connector exposes its definition and finishes through the generic device actions", async () => {
  const { t, read, name, owner, member, authorizeCloudflare } = await fixture();
  expect(Option.getOrThrow(Arr.findFirst((await read(owner.sessionToken)).categories, ({ kind }) => kind === "domain-host")).connectors).toMatchObject([
    { system: "cloudflare", name: "Cloudflare", connect: { inputs: [], steps: [{ kind: "device-code" }, { kind: "done" }] } },
  ]);
  const identity = { organizationName: name, system: "cloudflare" };
  const start = (sessionToken: string) => t.action(api.connections.start, { ...identity, sessionToken, inputs: {} });
  expect(await start(member.sessionToken)).toMatchObject({ status: "refused" });
  const started = await start(owner.sessionToken);
  expect(started).toMatchObject({
    status: "waiting",
    step: { kind: "device-code", verificationUrlComplete: "https://dash.cloudflare.com/?user_code=DISPLAY-ONLY" },
  });
  if (started.status !== "waiting") throw new Error("the device flow did not start");
  const poll = (sessionToken: string) => t.action(api.connections.poll, { ...identity, sessionToken, requestId: started.requestId });
  expect(await poll(member.sessionToken)).toMatchObject({ status: "refused" });
  expect(await poll(owner.sessionToken)).toMatchObject({ status: "waiting", step: { kind: "device-code", pollAfterMs: 7000 } });
  authorizeCloudflare();
  expect(await poll(owner.sessionToken)).toEqual({ status: "completed", step: { kind: "done", connectionId: "domainHostCloudflare:cloudflare-connection" } });
});

test("DigitalOcean declares its region input and exchanges OAuth only for the organization that started it", async () => {
  const restoreVariables = rememberVariables(["CONNECTION_KEY", "CONVEX_SITE_URL"]);
  process.env["CONNECTION_KEY"] = "1:" + Buffer.alloc(32, 7).toString("base64");
  process.env["CONVEX_SITE_URL"] = "https://jive-test.convex.site";
  try {
    const { t, read, name, owner, member, organization, computeConsents } = await fixture();
    expect(Option.getOrThrow(Arr.findFirst((await read(owner.sessionToken)).categories, ({ kind }) => kind === "compute")).connectors).toMatchObject([
      {
        system: "digitalocean",
        name: "DigitalOcean",
        connect: {
          inputs: [{ name: "region", input: { _tag: "Choice", options: expect.arrayContaining(["atl1"]) } }],
          steps: [{ kind: "oauth-pkce" }, { kind: "done" }],
        },
      },
    ]);
    const identity = { organizationName: name, system: "digitalocean" };
    const start = (sessionToken: string, region: string) => t.action(api.connections.start, { ...identity, sessionToken, inputs: { region } });
    expect(await start(member.sessionToken, "atl1")).toMatchObject({ status: "refused" });
    expect(await start(owner.sessionToken, "unknown")).toMatchObject({ status: "refused" });
    const started = await start(owner.sessionToken, "atl1");
    if (started.status !== "waiting" || started.step.kind !== "oauth-pkce") throw new Error("DigitalOcean OAuth did not start");
    const authorization = new URL(started.step.authorizationUrl);
    expect(authorization.origin).toBe("https://cloud.digitalocean.com");
    expect(Option.fromNullOr(authorization.searchParams.get("code_challenge_method"))).toEqual(Option.some("S256"));
    const state = Option.getOrThrow(Option.fromNullishOr(authorization.searchParams.get("state")));
    expect(await t.action(internal.connectorSignIns.receiveOAuth, { state, code: "provider-code" })).toBe(true);
    expect(await t.action(internal.connectorSignIns.receiveOAuth, { state, code: "replay" })).toBe(false);
    const consent = firstOf(computeConsents);
    expect(consent).toMatchObject({ organization, reach: ["*"] });
    expect(JSON.parse(consent.blob)).toEqual({
      code: "provider-code",
      verifier: expect.any(String),
      redirectUri: "https://jive-test.convex.site/connectors/oauth/callback",
      inputs: { region: "atl1" },
    });
    expect(await t.action(api.connections.poll, { ...identity, sessionToken: owner.sessionToken, requestId: started.requestId })).toEqual({
      status: "completed",
      step: { kind: "done", connectionId: "computeDigitalOcean:compute-connection" },
    });
  } finally {
    restoreVariables();
  }
});

test("the installed DigitalOcean component declares compute workers and filesystems", async () => {
  const t = convexTest(schema, modules);
  t.registerComponent("computeDigitalOcean", digitalOceanSchema, {
    "./_generated/api.ts": () => import("../node_modules/jive-connector-digitalocean/dist/component/_generated/api"),
    "./connection.ts": () => import("../node_modules/jive-connector-digitalocean/dist/component/connection"),
  });
  const types = await t.query(components.computeDigitalOcean.connection.types, {});
  expect(types.map(({ provider, type }) => provider + "/" + type).sort()).toEqual(["compute/filesystem", "compute/worker"]);
});

test("npm opens browser approval for a new connection while preserving the existing npm credential path", async () => {
  const legacy = await fixture();
  expect(
    await legacy.t.action(api.connections.start, {
      sessionToken: legacy.owner.sessionToken,
      organizationName: legacy.name,
      system: "npm",
      inputs: {},
    }),
  ).toEqual({ status: "refused", reason: "This organization already has an npm connection." });
  const { t, read, owner, member, name, authorizeNpm } = await fixture({ ...USUAL, legacyNpm: false });
  expect(Option.getOrThrow(Arr.findFirst((await read(owner.sessionToken)).categories, ({ kind }) => kind === "package-registry")).connectors).toMatchObject([
    { system: "npm", connectHosts: ["app"], connect: { inputs: [], steps: [{ kind: "device-code" }, { kind: "done" }] }, connections: [] },
  ]);
  const identity = { organizationName: name, system: "npm" };
  expect(await t.action(api.connections.start, { ...identity, sessionToken: member.sessionToken, inputs: {} })).toMatchObject({ status: "refused" });
  expect(await t.action(api.connections.start, { ...identity, sessionToken: owner.sessionToken, inputs: {} })).toMatchObject({
    status: "waiting",
    requestId: "npm-request",
    step: { kind: "device-code", userCode: "", verificationUrlComplete: "https://www.npmjs.com/login?next=fixture" },
  });
  authorizeNpm();
  expect(await t.action(api.connections.poll, { ...identity, sessionToken: owner.sessionToken, requestId: "npm-request" })).toEqual({
    status: "completed",
    step: { kind: "done", connectionId: "packageRegistryNpm:npm-connection" },
  });
});

test("workflow catalog checks membership and annotates only the current managed organization's bindings", async () => {
  const { t, name, organization, requestedOrganizations } = await fixture();
  const catalog = (sessionToken: string) =>
    t.query(makeFunctionReference<"query", { name: string; sessionToken: string }, Infer<typeof workflowCatalog>>("organizations:workflowCatalog"), {
      name,
      sessionToken,
    });
  await t.run(async ({ db }) => {
    const resource = await present(
      db
        .query("codeRepositories")
        .withIndex("by_organization", (q) => q.eq("organizationId", organization))
        .unique(),
    );
    const target = { team: 17, url: "https://canonical.convex.cloud" };
    await db.patch(organization, { convexServer: { hosting: "managed", ...target } });
    await db.insert("organizationSnapshots", {
      organizationId: organization,
      workflows: {
        target,
        sampledAt: 1,
        value: {
          status: "read",
          workflows: [{ name: "review", running: 0, waiting: 0, ends: [] }],
          resourceBindings: [
            {
              workflow: "review",
              resource: "source",
              provider: "git-host",
              type: "repository",
              connection: "gitHostGithub:gitHostGithub-connection",
              instance: resource._id,
            },
            {
              workflow: "review",
              resource: "other",
              provider: "git-host",
              type: "repository",
              connection: "gitHostGithub:foreign",
              instance: "foreign-instance",
            },
          ],
        },
      },
    });
    await db.insert("publicPackageNames", { name: "jive-agentic-workflow-unread", kind: "workflow", firstSeenAt: 1 });
    await db.insert("publicPackageNames", {
      name: "jive-agentic-workflow-review",
      kind: "workflow",
      firstSeenAt: 1,
      workflowMetadata: {
        sampledAt: 1,
        value: {
          status: "ready",
          version: "1.0.0",
          workflows: [
            {
              name: "review",
              resources: [
                { name: "source", provider: "git-host", type: "repository" },
                { name: "other", provider: "git-host", type: "repository" },
                { name: "wrongType", provider: "git-host", type: "organization" },
                { name: "compute", provider: "compute", type: "worker" },
              ],
            },
          ],
        },
      },
    });
  });
  expect(await refusal(catalog("stranger"))).toBe(NOT_A_MEMBER);
  expect(await refusal(catalog("unknown"))).toBe(NOT_SIGNED_IN);
  expect(requestedOrganizations.size).toBe(0);
  const member = await catalog("member");
  expect(member.canManage).toBe(false);
  expect(member.packages.map(({ name, status }) => [name, status])).toEqual([
    ["jive-agentic-workflow-review", "ready"],
    ["jive-agentic-workflow-unread", "pending"],
  ]);
  const resources = firstOf(firstOf(member.packages).workflows).resources;
  expect(resources.map(({ connectorPresent }) => connectorPresent)).toEqual([true, true, false, false]);
  expect(resources.map((resource) => Option.map(Option.fromNullOr(resource.binding), ({ resourceName }) => resourceName))).toEqual([
    Option.some("my-owner/my-code"),
    Option.none(),
    Option.none(),
    Option.none(),
  ]);
  expect([...requestedOrganizations]).toEqual([organization]);
  expect((await catalog("owner")).canManage).toBe(true);
  const duplicate = await t.run(({ db }) =>
    db.insert("publicPackageNames", {
      name: "jive-agentic-workflow-other-review",
      kind: "workflow",
      firstSeenAt: 1,
      workflowMetadata: {
        sampledAt: 1,
        value: {
          status: "ready",
          version: "1.0.0",
          workflows: [{ name: "review", resources: [{ name: "source", provider: "git-host", type: "repository" }] }],
        },
      },
    }),
  );
  const ambiguous = (await catalog("owner")).packages.flatMap(({ workflows }) =>
    workflows.flatMap(({ resources }) => resources.filter(({ name }) => name === "source").map((resource) => Option.fromNullOr(resource.binding))),
  );
  expect(ambiguous).toEqual([Option.none(), Option.none()]);
  await t.run(({ db }) => db.delete(duplicate));
  await t.run(({ db }) => db.patch(organization, { convexServer: { hosting: "managed", url: "https://replacement.convex.cloud", team: 17 } }));
  expect(Option.flatMapNullishOr(Arr.get(firstOf(firstOf((await catalog("owner")).packages).workflows).resources, 0), (found) => found.binding)).toEqual(
    Option.none(),
  );
});
