import { expect, test } from "bun:test";
import { actionGeneric, defineSchema, queryGeneric } from "convex/server";
import { v } from "convex/values";
import { convexTest } from "convex-test";
import { ConvexError } from "convex/values";
import { api } from "../convex/_generated/api";
import { NOT_A_MEMBER } from "../convex/model/organizationMembership";
import { NOT_SIGNED_IN } from "../convex/model/sessions";
import { sha256Hex } from "../convex/model/tokens";
import schema from "../convex/schema";
import jiraSchema from "../node_modules/jive-connector-task-board-jira/src/component/schema";

const modules = {
  "../convex/_generated/api.js": () => import("../convex/_generated/api.js"),
  "../convex/organizations.ts": () => import("../convex/organizations"),
  "../convex/connections.ts": () => import("../convex/connections"),
  "../convex/connectorSignIns.ts": () => import("../convex/connectorSignIns"),
};
const fakeComponent = defineSchema({});
const orgArg = { organization: v.string() };
const ambiguousConnection = { status: "refused", reason: "more than one connection is available; select a connection" } as const;

async function fixture(provider = "git-host", npm = false) {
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
  const register = (mount: string, provider: string, type: string, account: string | null) => {
    t.registerComponent(mount, fakeComponent, {
      "./_generated/api.js": () => Promise.resolve({}),
      "./connection.ts": async () => ({
        types: queryGeneric({ args: {}, handler: () => [{ provider, type, permissions: ["read"] }] }),
        ofOrganization: queryGeneric({ args: orgArg, handler: () => mount === "domainHostCloudflare" && cloudflareAuthorized
          ? { status: "connected", connection: "cloudflare-connection" } : ambiguousConnection }),
        forOrganization: queryGeneric({
          args: orgArg,
          handler: (_ctx, { organization }) => {
            requestedOrganizations.add(organization);
            return account !== null && organization === result.organization
              ? [{ connection: mount + "-connection", account: { name: account, id: "one-account" }, expiresAt: null }]
              : [];
          },
        }),
      }),
      "./deviceSignIn.ts": async () => ({
        start: actionGeneric({ args: { ...orgArg, owner: v.string() }, handler: () => ({
          status: "started", requestId: "cloudflare-request", userCode: "DISPLAY-ONLY", verificationUrl: "https://dash.cloudflare.com/",
          verificationUrlComplete: "https://dash.cloudflare.com/?user_code=DISPLAY-ONLY", expiresAt: Date.now() + 60_000, pollAfterMs: 5000,
        }) }),
        poll: actionGeneric({ args: { owner: v.string(), requestId: v.string(), uses: v.array(v.object({ organization: v.string(), reach: v.array(v.string()) })) },
          handler: () => cloudflareAuthorized ? { status: "connected", account: "Cloudflare owner" } : { status: "pending", pollAfterMs: 7000 },
        }),
      }),
      "./resource.ts": async () => ({
        packagesOfCodeRepositories: queryGeneric({
          args: { codeRepositoryIds: v.array(v.string()) },
          handler: (_ctx, { codeRepositoryIds }) => codeRepositoryIds.length === 0 ? [] : [
            { packageName: "our-package", codeRepositoryId: codeRepositoryIds[0], lastProvisionedAt: 1 },
            { packageName: "other-package", codeRepositoryId: "unrequested-repository", lastProvisionedAt: 1 },
          ],
        }),
      }),
    });
  };
  register("backendHostConvex", "backend-host", "server", null);
  register("domainHostCloudflare", "domain-host", "zone", null);
  register("gitHostGithub", provider, "repository", "real-account");
  register("packageRegistryNpm", "package-registry", "package", npm ? "npm-account" : null);
  register("npmConnector", "package-registry", "package", npm ? "npm-account" : null);
  t.registerComponent("taskBoardJira", jiraSchema, {
    "./_generated/api.ts": () => import("../node_modules/jive-connector-task-board-jira/src/component/_generated/api"),
    "./connection.ts": () => import("../node_modules/jive-connector-task-board-jira/src/component/connection"),
  });
  t.registerComponent("accountKeys", fakeComponent, {
    "./_generated/api.js": () => Promise.resolve({}),
    "./npmConnection.ts": async () => ({
      status: queryGeneric({
        args: { organizationId: v.string() },
        handler: (_ctx, { organizationId }) => ({ hasToken: organizationId === result.organization, passkeyRegistered: false }),
      }),
    }),
  });
  const read = (sessionToken: string, name = result.name) => t.query(api.organizations.connectorGroups, { sessionToken, name });
  return { t, read, requestedOrganizations, authorizeCloudflare: () => { cloudflareAuthorized = true; }, ...result };
}

async function refusal(call: Promise<unknown>) {
  const error = await call.catch((cause: unknown) => cause);
  expect(error).toBeInstanceOf(ConvexError);
  return (error as ConvexError<string>).data;
}

test("membership is checked before looking at mounting or connections, and only owners connect", async () => {
  const { t, read, name, owner, stranger, member, requestedOrganizations } = await fixture();
  expect(await refusal(read("unknown"))).toBe(NOT_SIGNED_IN);
  expect(await refusal(read(stranger.sessionToken))).toBe(NOT_A_MEMBER);
  expect(await refusal(read(member.sessionToken, "outside"))).toBe(NOT_A_MEMBER);
  expect(requestedOrganizations.size).toBe(0);
  expect((await read(owner.sessionToken)).canConnect).toBe(true);
  expect((await read(member.sessionToken)).canConnect).toBe(false);
  expect((await t.action(api.connections.start, { sessionToken: member.sessionToken, organizationName: name, system: "github", inputs: {} })).status).toBe("refused");
});

test("connectors use their declared provider, the real account name and only the member's resources", async () => {
  const { read, member, organization, requestedOrganizations } = await fixture("new-provider");
  const result = await read(member.sessionToken);
  expect(result.categories.map(({ kind }) => kind)).toEqual(["backend-host", "domain-host", "new-provider", "package-registry", "task-board"]);
  const provider = result.categories.find(({ kind }) => kind === "new-provider");
  expect(provider).toMatchObject({ kind: "new-provider", name: "New provider" });
  expect(provider).not.toHaveProperty("packageName");
  const git = result.categories.find(({ kind }) => kind === "new-provider")?.connectors;
  expect(git).toMatchObject([{
    system: "github", name: "GitHub", connectHosts: expect.arrayContaining(["app"]), resourceTypes: ["repository"],
    connections: [{ accountName: "real-account", resources: [{ type: "repository", name: "my-owner/my-code" }] }],
  }]);
  expect(requestedOrganizations).toEqual(new Set([organization]));
  const pkg = result.categories.find(({ kind }) => kind === "package-registry")?.connectors;
  expect(pkg).toMatchObject([{
    system: "npm", connectHosts: [],
    connections: [{ accountName: null, resources: [{ type: "package", name: "our-package" }] }],
  }]);
  expect(JSON.stringify(result)).not.toContain("other-code");
  expect(JSON.stringify(result)).not.toContain("other-package");
});

test("a disconnect without a selected connection preserves the connector's ambiguity refusal", async () => {
  const { t, name, owner } = await fixture();
  expect(await t.action(api.connections.disconnect, {
    sessionToken: owner.sessionToken, organizationName: name, system: "github",
  })).toEqual(ambiguousConnection);
});

test("two mounts of the same system and account give one entry and the real name takes precedence", async () => {
  const { read, member } = await fixture(undefined, true);
  const groups = await read(member.sessionToken);
  expect(groups.categories.find(({ kind }) => kind === "package-registry")?.connectors).toMatchObject([
    { system: "npm", connections: [{ connectionId: "packageRegistryNpm:packageRegistryNpm-connection", accountName: "npm-account" }] },
  ]);
});

test("mounting Jira lists its read-only extension option without connecting any account", async () => {
  const { read, owner, member } = await fixture();
  const groups = await read(owner.sessionToken);
  expect(groups.canConnect).toBe(true);
  expect(groups.categories.find(({ kind }) => kind === "task-board")?.connectors).toEqual([
    { system: "jira", name: "Jira", connectHosts: ["extension"], connect: null, resourceTypes: ["board", "task"], connections: [] },
  ]);
  expect((await read(member.sessionToken)).canConnect).toBe(false);
});


test("the installed Cloudflare connector exposes its definition and finishes through the generic device actions", async () => {
  const { t, read, name, owner, member, authorizeCloudflare } = await fixture();
  expect((await read(owner.sessionToken)).categories.find(({ kind }) => kind === "domain-host")?.connectors).toMatchObject([
    { system: "cloudflare", name: "Cloudflare", connect: { inputs: [], steps: [{ kind: "device-code" }, { kind: "done" }] } },
  ]);
  const identity = { organizationName: name, system: "cloudflare" };
  const start = (sessionToken: string) => t.action(api.connections.start, { ...identity, sessionToken, inputs: {} });
  expect(await start(member.sessionToken)).toMatchObject({ status: "refused" });
  const started = await start(owner.sessionToken);
  expect(started).toMatchObject({ status: "waiting", step: { kind: "device-code", verificationUrlComplete: "https://dash.cloudflare.com/?user_code=DISPLAY-ONLY" } });
  if (started.status !== "waiting") throw new Error("the device flow did not start");
  const poll = (sessionToken: string) => t.action(api.connections.poll, { ...identity, sessionToken, requestId: started.requestId });
  expect(await poll(member.sessionToken)).toMatchObject({ status: "refused" });
  expect(await poll(owner.sessionToken)).toMatchObject({ status: "waiting", step: { kind: "device-code", pollAfterMs: 7000 } });
  authorizeCloudflare();
  expect(await poll(owner.sessionToken)).toEqual({ status: "completed", step: { kind: "done", connectionId: "domainHostCloudflare:cloudflare-connection" } });
});
