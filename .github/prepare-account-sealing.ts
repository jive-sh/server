import { source, withAdminRead, type Query, type Row } from "./inventory-socket";

const target = "https://fiery-rat-314.convex.cloud";
const oldName = "CONNECTION_KEY";
const newName = "ACCOUNT_SEALING_KEY";
const envQuery = "_system/cli/queryEnvironmentVariables:get";
let stage = "hosted credential";
let httpStatus: number | undefined;
let alias = "unchecked";

function check(condition: unknown): asserts condition {
  if (!condition) throw new Error("check failed");
}
function isRow(value: unknown): value is Row {
  return typeof value === "object" && value !== null;
}
async function env(query: Query, name: string) {
  const row = await query(envQuery, { name });
  if (row === null) return null;
  check(isRow(row) && row.name === name && typeof row.value === "string");
  return row.value;
}
async function rows(query: Query, table: string, scope = ""): Promise<Row[]> {
  const page = await query("_system/cli/tableData", { table, order: "asc", paginationOpts: { cursor: null, numItems: 100 } }, scope);
  check(isRow(page) && page.isDone === true && Array.isArray(page.page) && page.page.every(isRow));
  return page.page;
}

try {
  const token = process.env.CONVEX_TEAM_ACCESS_TOKEN?.trim();
  check(token);
  await withAdminRead(source, token, async query => {
    stage = "read exact main key and alias";
    const key = await env(query, oldName);
    check(key !== null && key.length > 0);
    const current = await env(query, newName);
    if (current === null) {
      stage = "set account alias on main";
      const response = await fetch(source + "/api/update_environment_variables", {
        method: "POST", redirect: "error",
        headers: { Authorization: "Convex " + token, "Content-Type": "application/json", "Convex-Client": "npm-1.48.0" },
        body: JSON.stringify({ changes: [{ name: newName, value: key }] }),
      });
      httpStatus = response.status;
      await response.body?.cancel();
      check(response.ok);
      alias = "created";
    } else if (current === key) {
      alias = "already-matched";
    } else {
      alias = "existing-different";
      throw new Error("refusing replacement");
    }
    stage = "verify both main variables equal";
    check(await env(query, oldName) === key && await env(query, newName) === key);
    console.log("ACCOUNT_ALIAS=" + JSON.stringify({ alias, bytesMatch: true, oldKeyRetained: true }));
    stage = "read source cutover references";
    const organizations = new Map((await rows(query, "organizations")).map(row => [row._id, row.name]));
    const kindNames = new Set(["convex-deployment", "connector-package-registry"]);
    const bindingKinds = (await rows(query, "resourceImplementations")).map(row => ({
      org: organizations.get(row.organizationId) ?? "<unresolved>",
      kind: typeof row.kind === "string" && kindNames.has(row.kind) ? row.kind : "<other>",
    }));
    const workers = (await rows(query, "workers", "computeDigitalOcean")).map(row => ({
      org: organizations.get(row.organization) ?? "<unresolved>",
      state: ["starting", "running", "succeeded", "failed", "timedOut"].includes(String(row.state)) ? row.state : "<unknown>",
      machineRemovalRecorded: typeof row.machineRemovedAt === "number",
      outputReferencePresent: typeof row.output === "string",
    }));
    const oauth = (await rows(query, "connectorOAuthRequests")).map(row => {
      const status = isRow(row.state) ? row.state.status : null;
      return {
        org: organizations.get(row.organization) ?? "<unresolved>",
        active: typeof row.expiresAt === "number" && row.expiresAt > Date.now() && (status === "waiting" || status === "exchanging"),
        completedReference: status === "completed",
      };
    });
    console.log("SOURCE_REFERENCES=" + JSON.stringify({ bindingKinds, workers, oauth }));
  });
  stage = "read destination npm bindings and grants";
  await withAdminRead(target, token, async query => {
    const packages = await rows(query, "packages", "packageRegistryNpm");
    const grants = await rows(query, "grants", "packageRegistryNpm");
    const publishGrants = grants.filter(row => row.resourceType === "package" && row.permission === "publish");
    console.log("DESTINATION_NPM_REFERENCES=" + JSON.stringify({
      packages: packages.length, packagesWithGitHubRepositoryId: packages.filter(row => /^\d+$/.test(String(row.codeRepositoryId))).length,
      grants: grants.length, publishGrants: publishGrants.length,
      publishGrantsWithGitHubRepositoryHolder: publishGrants.filter(row => /^repository:\d+$/.test(String(row.holder))).length,
    }));
  });
} catch {
  console.log("CUTOVER_PREP_STOP=" + JSON.stringify({ stage, alias, httpStatus }));
  process.exitCode = 1;
}
