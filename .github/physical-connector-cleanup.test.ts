import { expect, test } from "bun:test";
import { cleanup, dashboardDelete, retiredComponents } from "./physical-connector-cleanup";
import { source, type Query } from "./inventory-socket";

const attested = {
  source, orgProofVerified: true, callersFencedAndDrained: true, finalCensusReconciled: true,
  mainRemovalDeployed: true, mainRemovalSha: "a".repeat(40),
  orgProofRun: "https://github.com/jive-sh/jive-sh-organization/actions/runs/1",
  fencedCensusRun: "https://github.com/jive-sh/server/actions/runs/2",
  mainRemovalRun: "https://github.com/jive-sh/server/actions/runs/3",
};

function fixture() {
  const components = new Map<string, { id: string; state: string }>([
    ["accountKeys", { id: "keep", state: "active" }],
    ...retiredComponents.map(path => [path, { id: "fixture-" + path, state: "unmounted" }] as const),
  ]);
  const root = new Set(["accounts", "organizations", "sessions", "connectionRequests", "connectorOAuthRequests", "organizationSnapshots"]);
  const accounts = new Set(["sshKeys", "accessTokenSigningKeys", "convexServerCredentials", "workerSigningKeys", "npmConnections", "signingPasskeys"]);
  const writes: [string, unknown][] = [];
  const query: Query = async (path, args, scope) => {
    if (path.endsWith("components:list")) return [...components].map(([path, value]) => ({ path, ...value }));
    if (path.endsWith("/tables")) return { page: [...(scope === "accountKeys" ? accounts : root)].map(name => ({ name })), isDone: true };
    if (path.endsWith("/getSchemas")) return { active: '{"tables":[]}' };
    if (path.endsWith("/tableData")) {
      const data = args.table === "organizations" ? [{ name: "jive-sh", _id: "org" }]
        : args.table === "npmConnections" ? [{ organizationId: "org", connector: "npm" }]
          : args.table === "connectorOAuthRequests" ? [{ expiresAt: 1 }] : [];
      return { page: data, isDone: true };
    }
    throw new Error("unexpected query");
  };
  const remove = async (path: string, payload: object) => {
    writes.push([path, payload]);
    if (path === "/api/delete_component") {
      for (const [name, component] of components) {
        if (component.id === (payload as { componentId: string }).componentId) components.delete(name);
      }
    } else {
      const { tableNames, componentId } = payload as { tableNames: string[]; componentId: string | null };
      for (const table of tableNames) (componentId === null ? root : accounts).delete(table);
    }
  };
  return { query, remove, writes, root, accounts, components };
}

test("removes the eight retired components and four legacy tables, preserving account keys and snapshots", async () => {
  const state = fixture();
  expect(await cleanup(state.query, state.remove, attested)).toEqual({
    componentsRemoved: [...retiredComponents],
    rootTablesRemoved: ["connectionRequests", "connectorOAuthRequests"],
    accountTablesRemoved: ["npmConnections", "signingPasskeys"],
  });
  expect(state.writes).toEqual([
    ...retiredComponents.map(path => ["/api/delete_component", { componentId: "fixture-" + path }] as [string, unknown]),
    ["/api/delete_tables", { tableNames: ["connectionRequests", "connectorOAuthRequests"], componentId: null }],
    ["/api/delete_tables", { tableNames: ["npmConnections", "signingPasskeys"], componentId: "keep" }],
  ]);
  expect([...state.components.keys()]).toEqual(["accountKeys"]);
  expect(state.root.has("organizationSnapshots")).toBe(true);
  expect(state.accounts.has("workerSigningKeys")).toBe(true);
  state.writes.length = 0;
  await cleanup(state.query, state.remove, attested);
  expect(state.writes).toEqual([]);
});

test("rejects a missing attestation or active mount before making any writes", async () => {
  const state = fixture();
  await expect(cleanup(state.query, state.remove, {})).rejects.toThrow("explicit cutover attestation");
  state.components.get("gitHostGithub")!.state = "active";
  await expect(cleanup(state.query, state.remove, attested)).rejects.toThrow("still mounted");
  expect(state.writes).toEqual([]);
});

test("rejects an extant schema reference even when a legacy table is no longer declared", async () => {
  const state = fixture();
  const query: Query = async (path, args, scope) => path.endsWith("/getSchemas")
    ? { active: '{"tables":[{"tableName":"unrelated","documentType":{"type":"id","tableName":"connectionRequests"}}]}' }
    : state.query(path, args, scope);
  await expect(cleanup(query, state.remove, attested)).rejects.toThrow("still declared or referenced");
  expect(state.writes).toEqual([]);
});

test("uses exact dashboard paths and reports permission denial without showing the response body", async () => {
  const transport = Object.assign(async (url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    expect(url).toBe(source + "/api/delete_component");
    expect(init?.method).toBe("POST");
    expect(init?.redirect).toBe("error");
    expect(new Headers(init?.headers).get("Authorization")).toBe("Convex synthetic");
    expect(JSON.parse(String(init?.body))).toEqual({ componentId: "fixture" });
    return new Response("fake sensitive backend error detail", { status: 403 });
  }, { preconnect: fetch.preconnect });
  await expect(dashboardDelete("synthetic", "/api/delete_component", { componentId: "fixture" }, transport)).rejects.toThrow(/^dashboard cleanup HTTP 403$/);
});
