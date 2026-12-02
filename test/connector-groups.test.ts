import { expect, test } from "bun:test";
import { defineSchema, queryGeneric } from "convex/server";
import { v } from "convex/values";
import { convexTest } from "convex-test";
import { ConvexError } from "convex/values";
import { api } from "../convex/_generated/api";
import { collectConnectorCategories } from "../convex/model/connectorCatalog";
import { NOT_A_MEMBER } from "../convex/model/organizationMembership";
import { NOT_SIGNED_IN } from "../convex/model/sessions";
import { sha256Hex } from "../convex/model/tokens";
import schema from "../convex/schema";
import jiraSchema from "../node_modules/jive-connector-task-board-jira/src/component/schema";

const modules = {
  "../convex/_generated/api.js": () => import("../convex/_generated/api.js"),
  "../convex/organizations.ts": () => import("../convex/organizations"),
  "../convex/connections.ts": () => import("../convex/connections"),
};
const fakeComponent = defineSchema({});
const orgArg = { organization: v.string() };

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
    await db.insert("connectorCategories", {
      collectedAt: createdAt,
      categories: [
        { kind: "git-host", name: "Git host", packageName: "jive-abstract-connector-git-host" },
        { kind: "moon-base", name: "Moon base", packageName: "jive-abstract-connector-moon-base" },
        { kind: "package-registry", name: "Package registry", packageName: "jive-abstract-connector-package-registry" },
      ],
    });
    return { name, organization, outside, owner, member, stranger };
  });
  const requestedOrganizations = new Set<string>();
  const register = (mount: string, provider: string, type: string, account: string | null) => {
    t.registerComponent(mount, fakeComponent, {
      "./_generated/api.js": () => Promise.resolve({}),
      "./connection.ts": async () => ({
        types: queryGeneric({ args: {}, handler: () => [{ provider, type, permissions: ["read"] }] }),
        ofOrganization: queryGeneric({
          args: orgArg,
          handler: (_ctx, { organization }) => {
            requestedOrganizations.add(organization);
            return account !== null && organization === result.organization ? { status: "connected", connection: mount + "-connection" } : { status: "missing" };
          },
        }),
        status: queryGeneric({
          args: { ...orgArg, connection: v.string() },
          handler: () => ({ status: "connected", account: { name: account, id: "one-account" }, expiresAt: null }),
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
  return { t, read, requestedOrganizations, ...result };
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
  expect((await t.action(api.connections.startGitHub, { sessionToken: member.sessionToken, organizationName: name })).status).toBe("refused");
});

test("connectors use their declared provider, the real account name and only the member's resources", async () => {
  const { read, member, organization, requestedOrganizations } = await fixture("new-provider");
  const result = await read(member.sessionToken);
  expect(result.categories.map(({ kind }) => kind)).toEqual(["git-host", "moon-base", "new-provider", "package-registry", "task-board"]);
  expect(result.categories[1]).toMatchObject({ kind: "moon-base", connectors: [] });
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
    { system: "jira", name: "Jira", connectHosts: ["extension"], resourceTypes: ["board", "task"], connections: [] },
  ]);
  expect((await read(member.sessionToken)).canConnect).toBe(false);
});

test("npm abstract category discovery follows pages and returns available packages even without mounts", async () => {
  const base = "jive-abstract-connector-";
  const starts: string[] = [];
  const entries = ["absent", "moon-base", "task-board"].map((suffix) => base + suffix);
  const fake = (async (raw: URL) => {
    if (raw.hostname === "replicate.npmjs.com") {
      const start = JSON.parse(raw.searchParams.get("startkey")!) as string;
      starts.push(start);
      expect(JSON.parse(raw.searchParams.get("endkey")!)).toBe("jive-abstract-connector.");
      const rows = entries.filter((id) => id >= start).slice(0, 2).map((id) => ({ id }));
      return Response.json({ rows });
    }
    const name = raw.pathname.split("/")[1]!;
    if (name === entries[0]) return new Response(null, { status: 404 });
    return Response.json({ name, version: "1.0.0" });
  }) as typeof fetch;
  expect(await collectConnectorCategories(fake)).toEqual([
    { kind: "moon-base", name: "Moon base", packageName: entries[1] },
    { kind: "task-board", name: "Task board", packageName: entries[2] },
  ]);
  expect(starts).toEqual([base, entries[1], entries[2]]);
});
