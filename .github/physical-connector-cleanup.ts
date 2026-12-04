import { source, withAdminRead, type Query, type Row } from "./inventory-socket";

export const retiredComponents = [
  "backendHostConvex", "computeDigitalOcean", "domainHostCloudflare", "gitHostGithub",
  "npmConnector", "packageRegistryNpm", "staticSiteHostGithubPages", "taskBoardJira",
] as const;
const rootTargets = ["connectionRequests", "connectorOAuthRequests"] as const;
const accountTargets = ["npmConnections", "signingPasskeys"] as const;
const retainedAccounts = ["sshKeys", "accessTokenSigningKeys", "convexServerCredentials"] as const;
const retainedRoot = ["accounts", "organizations", "sessions"] as const;
const runRef = /^https:\/\/github\.com\/jive-sh\/[a-z0-9-]+\/actions\/runs\/\d+$/;

export function requireValue(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new Error(reason);
}
export function row(value: unknown): value is Row {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
export async function tableNames(query: Query, scope: string) {
  const answer = await query("_system/cli/tables", { paginationOpts: { cursor: null, numItems: 100 } }, scope);
  requireValue(row(answer) && answer.isDone === true && Array.isArray(answer.page), "table inventory incomplete");
  requireValue(answer.page.every(entry => row(entry) && typeof entry.name === "string"), "table inventory malformed");
  return new Set<string>(answer.page.map(entry => entry.name));
}

export async function inspect(query: Query) {
  const list = await query("_system/frontend/components:list", {});
  requireValue(Array.isArray(list), "component inventory unavailable");
  const components = new Map<string, { id: string; state: string }>();
  for (const component of list) {
    requireValue(row(component) && typeof component.path === "string" && typeof component.id === "string" && typeof component.state === "string", "component inventory malformed");
    requireValue(!components.has(component.path), "duplicate component path");
    components.set(component.path, { id: component.id, state: component.state });
  }
  requireValue(components.get("accountKeys")?.state === "active", "accountKeys is not active");
  const root = await tableNames(query, "");
  const accountKeys = await tableNames(query, "accountKeys");
  requireValue(retainedRoot.every(table => root.has(table)), "required main root data missing");
  requireValue(retainedAccounts.every(table => accountKeys.has(table)), "required account key data missing");
  return { components, root, accountKeys };
}

export function attestation(value: unknown) {
  requireValue(row(value) && value.source === source && value.orgProofVerified === true
    && value.callersFencedAndDrained === true && value.finalCensusReconciled === true && value.mainRemovalDeployed === true
    && typeof value.orgProofRun === "string" && runRef.test(value.orgProofRun)
    && typeof value.fencedCensusRun === "string" && runRef.test(value.fencedCensusRun)
    && typeof value.mainRemovalRun === "string" && runRef.test(value.mainRemovalRun)
    && typeof value.mainRemovalSha === "string" && /^[0-9a-f]{40}$/.test(value.mainRemovalSha), "explicit cutover attestation required");
}

async function confirmSchema(query: Query, componentId: string | null, candidates: readonly string[]) {
  const schemas = await query("_system/frontend/getSchemas", { componentId });
  requireValue(row(schemas) && typeof schemas.active === "string" && schemas.inProgress === undefined, "active schema unavailable or still validating");
  const activeSchema = schemas.active;
  const schema: unknown = JSON.parse(activeSchema);
  requireValue(row(schema) && Array.isArray(schema.tables), "unrecognized active schema");
  // This catches declarations as well as v.id references to the legacy table.
  requireValue(candidates.every(table => !activeSchema.includes(JSON.stringify(table))), "a cleanup table is still declared or referenced");
}

async function rowsIn(query: Query, scope: string, table: string) {
  const result = await query("_system/cli/tableData", { table, order: "asc", paginationOpts: { cursor: null, numItems: 100 } }, scope);
  requireValue(row(result) && result.isDone === true && Array.isArray(result.page) && result.page.every(row), "legacy table read incomplete");
  return result.page as Row[];
}

export async function cleanup(query: Query, remove: (path: string, body: object) => Promise<void>, attest: unknown) {
  attestation(attest);
  const before = await inspect(query);
  requireValue(retiredComponents.every(path => [undefined, "unmounted"].includes(before.components.get(path)?.state)), "connector components are still mounted");
  requireValue([...before.components.keys()].every(path => !retiredComponents.some(retired => path.startsWith(retired + "/"))), "nested component is outside cleanup scope");
  const root = rootTargets.filter(table => before.root.has(table));
  const accounts = accountTargets.filter(table => before.accountKeys.has(table));
  const accountId = before.components.get("accountKeys")!.id;
  if (root.length) await confirmSchema(query, null, root);
  if (accounts.length) await confirmSchema(query, accountId, accounts);
  if (accounts.includes("signingPasskeys")) {
    requireValue((await rowsIn(query, "accountKeys", "signingPasskeys")).length === 0, "unexpected legacy npm passkey");
  }
  if (accounts.includes("npmConnections")) {
    const organizations = await rowsIn(query, "", "organizations");
    const owners = organizations.filter(entry => entry.name === "jive-sh");
    const npm = await rowsIn(query, "accountKeys", "npmConnections");
    requireValue(owners.length === 1 && npm.length <= 1
      && npm.every(entry => entry.organizationId === owners[0]!._id && entry.connector === "npm"), "unexpected legacy npm owner or count");
  }
  for (const table of root) {
    const requests = await rowsIn(query, "", table);
    requireValue(requests.every(request => typeof request.expiresAt === "number" && request.expiresAt <= Date.now()), "unexpired source connector request");
  }

  for (const path of retiredComponents) {
    const component = before.components.get(path);
    if (component === undefined) continue;
    await remove("/api/delete_component", { componentId: component.id });
    console.log("CLEANUP_COMPONENT=" + path);
  }
  if (root.length) await remove("/api/delete_tables", { tableNames: root, componentId: null });
  if (accounts.length) await remove("/api/delete_tables", { tableNames: accounts, componentId: accountId });

  const after = await inspect(query);
  requireValue(retiredComponents.every(path => !after.components.has(path)), "a retired component is still present");
  requireValue(rootTargets.every(table => !after.root.has(table)) && accountTargets.every(table => !after.accountKeys.has(table)), "a legacy table is still present");
  requireValue([...before.root].filter(table => !rootTargets.some(target => target === table)).every(table => after.root.has(table)), "an unrelated root table is missing");
  requireValue([...before.accountKeys].filter(table => !accountTargets.some(target => target === table)).every(table => after.accountKeys.has(table)), "an unrelated accountKeys table is missing");
  requireValue([...before.components].filter(([path]) => !retiredComponents.some(target => target === path)).every(([path, component]) => after.components.get(path)?.id === component.id), "an unrelated component changed");
  return { componentsRemoved: retiredComponents.filter(path => before.components.has(path)), rootTablesRemoved: root, accountTablesRemoved: accounts };
}

export async function dashboardDelete(token: string, path: string, body: object, request = fetch) {
  requireValue(path === "/api/delete_component" || path === "/api/delete_tables", "endpoint outside cleanup scope");
  const response = await request(source + path, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(30_000),
    headers: { Authorization: "Convex " + token, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  await response.body?.cancel();
  requireValue(response.status === 200, "dashboard cleanup HTTP " + response.status);
}

if (import.meta.main) {
  const apply = process.argv[2] === "--apply";
  let confirmed: unknown;
  try {
    requireValue(process.argv[2] === "--verify" || apply, "use --verify or --apply");
    if (apply) {
      requireValue(process.env.JIVE_ENABLE_PHYSICAL_CONNECTOR_CLEANUP === "1" && !!process.argv[3], "hosted cleanup execution is disabled");
      confirmed = await Bun.file(process.argv[3]!).json();
      attestation(confirmed);
    }
    const token = process.env.CONVEX_TEAM_ACCESS_TOKEN?.trim();
    requireValue(token, "hosted admin credential unavailable");
    await withAdminRead(source, token, async query => {
      if (apply) {
        const result = await cleanup(query, (path, body) => dashboardDelete(token, path, body), confirmed);
        console.log("CONNECTOR_PHYSICAL_CLEANUP=" + JSON.stringify(result));
      } else {
        const state = await inspect(query);
        console.log("CONNECTOR_CLEANUP_PREFLIGHT=" + JSON.stringify({
          components: retiredComponents.map(path => ({ path, state: state.components.get(path)?.state ?? "absent" })),
          rootTables: rootTargets.filter(table => state.root.has(table)),
          accountTables: accountTargets.filter(table => state.accountKeys.has(table)),
          retainedAccountTablesPresent: true,
          productionDeletesEnabled: false,
        }));
      }
    });
  } catch (failure) {
    // Never replay a remote response, parser detail, secret, or request body.
    const message = failure instanceof Error ? failure.message : "";
    const safe = /^(dashboard cleanup HTTP \d+|explicit cutover attestation required|hosted cleanup execution is disabled|connector components are still mounted|a cleanup table is still declared or referenced)$/.test(message);
    console.error("CONNECTOR_CLEANUP_STOP=" + (safe ? message : "precondition or verification failed"));
    process.exitCode = 1;
  }
}
