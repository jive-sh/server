import { BaseConvexClient } from "convex/browser";

export const source = "https://adventurous-viper-740.convex.cloud";
export type Row = Record<string, unknown>;
export type Query = (path: string, args: Record<string, any>, component?: string) => Promise<unknown>;

function record(value: unknown): value is Row {
  return typeof value === "object" && value !== null;
}

export async function census(query: Query) {
  const components = await query("_system/frontend/components:list", {});
  if (!Array.isArray(components) || components.length === 0) throw new Error("component discovery");
  const componentStates = components.flatMap(row => typeof row?.path === "string" && row.path
    ? [{ path: row.path as string, state: row.state === "active" ? "active" : row.state === "unmounted" ? "unmounted" : "unknown" }]
    : []).sort((left, right) => left.path.localeCompare(right.path));
  const mounts = componentStates.map(row => row.path);
  if (mounts.length === 0) throw new Error("component discovery");

  async function pages(path: string, args: Row, scope: string, visit: (row: Row) => void) {
    let cursor: string | null = null;
    for (let index = 0; index < 200; index++) {
      const page = await query(path, { ...args, paginationOpts: { numItems: 100, cursor } }, scope);
      if (!record(page) || !Array.isArray(page.page) || !page.page.every(record)) throw new Error("invalid page");
      for (const row of page.page) visit(row);
      if (page.isDone === true) return;
      if (typeof page.continueCursor !== "string" || cursor === page.continueCursor) throw new Error("invalid cursor");
      cursor = page.continueCursor;
    }
    throw new Error("page limit");
  }

  const organizations = new Map<string, { name: string; target: string | null }>();
  await pages("_system/cli/tableData", { table: "organizations", order: "asc" }, "", row => {
    if (typeof row._id !== "string" || typeof row.name !== "string") throw new Error("invalid organization");
    const server = row.convexServer;
    const target = record(server) && typeof server.url === "string" && /^https:\/\/[a-z0-9-]+\.convex\.cloud$/.test(server.url) ? server.url : null;
    const organization = { name: row.name, target };
    organizations.set(row._id, organization);
    organizations.set(row.name, organization);
  });

  const results: Array<{ scope: string; table: string; total: number | null; owners: Record<string, number>; legacyHolderCandidates?: number }> = [];
  const gaps: string[] = [];
  const rootRelevant = /^(accounts|organizations|codeRepositories|resourceImplementations|pipelineSessions)$|connection|githubApp|grant|signing/i;
  const ownershipTables = /connection|grant|admission|signIn|signing|worker|package|reservation|claim|credential|repository|resourceImplementation|pipelineSession/i;
  const ownerName = (raw: unknown) => typeof raw === "string" ? organizations.get(raw)?.name : undefined;
  for (const scope of ["", ...mounts]) {
    const tables: string[] = [];
    const connectionOwners = new Map<string, string>();
    try {
      await pages("_system/cli/tables", {}, scope, row => {
        if (typeof row.name !== "string") throw new Error("invalid table");
        tables.push(row.name);
      });
    } catch {
      gaps.push((scope || "root") + "/<tables>");
      continue;
    }
    // Read connections before their grants and use rows so legacy grants without an org can be attributed.
    for (const table of tables.sort((a, b) => a === "connections" ? -1 : b === "connections" ? 1 : a.localeCompare(b))) {
      const owners: Record<string, number> = Object.create(null);
      let total: number | null = null;
      let legacyHolderCandidates = 0;
      const group = ownershipTables.test(table) && (Boolean(scope) || rootRelevant.test(table));
      try {
        if (group) {
          let count = 0;
          await pages("_system/cli/tableData", { table, order: "asc" }, scope, row => {
            count++;
            const owner = ownerName(row.organization ?? row.organizationId)
              ?? (typeof row.connection === "string" ? connectionOwners.get(row.connection) : undefined)
              ?? "<unresolved>";
            owners[owner] = (owners[owner] ?? 0) + 1;
            if (table === "connections" && typeof row._id === "string") connectionOwners.set(row._id, owner);
            if (table === "grants" && typeof row.holder === "string" && /^[a-z0-9]{20,40}$/.test(row.holder)) legacyHolderCandidates++;
          });
          total = count;
        } else {
          const value = await query("_system/cli/tableSize:default", { tableName: table }, scope);
          const count = typeof value === "bigint" ? Number(value) : value;
          if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) throw new Error("invalid count");
          total = count;
        }
      } catch {
        gaps.push((scope || "root") + "/" + table);
      }
      results.push({ scope: scope || "root", table, total, owners, ...(table === "grants" ? { legacyHolderCandidates } : {}) });
    }
  }
  const variables = await query("_system/frontend/listEnvironmentVariables", {});
  const environmentVariableNames = Array.isArray(variables)
    ? variables.flatMap(row => typeof row?.name === "string" && /^[A-Z0-9_]+$/.test(row.name) ? [row.name] : []).sort()
    : null;
  return { sampledAt: new Date().toISOString(), source, organizations: [...new Set(organizations.values())], mounts, componentStates, environmentVariableNames, results, gaps };
}

// The CLI admin client uses these SDK methods, which are omitted from public declarations.
type AdminSocket = BaseConvexClient & {
  setAdminAuth(key: string): void;
  localQueryResultByToken(token: string): unknown;
  subscribe(path: string, args: Record<string, any>, options: { componentPath: string }): { queryToken: string; unsubscribe(): void };
};

export async function withAdminRead<T>(url: string, key: string, read: (query: Query) => Promise<T>) {
  const pending = new Map<string, (value: unknown) => void>();
  const client = new BaseConvexClient(url, tokens => {
    for (const token of tokens) {
      const finish = pending.get(token);
      if (finish === undefined) continue;
      try { finish(client.localQueryResultByToken(token)); }
      catch { finish(undefined); }
    }
  }, { unsavedChangesWarning: false, logger: false }) as AdminSocket;
  client.setAdminAuth(key);
  const query: Query = (path, args, componentPath = "") => new Promise(resolve => {
    const { queryToken, unsubscribe } = client.subscribe(path, args, { componentPath });
    const finish = (value: unknown) => {
      clearTimeout(timer);
      pending.delete(queryToken);
      unsubscribe();
      resolve(value);
    };
    const timer = setTimeout(() => finish(undefined), 4_500);
    pending.set(queryToken, finish);
  });
  try { return await read(query); }
  finally { await client.close(); }
}

if (import.meta.main) {
  let complete = false;
  for (const variable of ["CONVEX_DEPLOY_KEY", "CONVEX_TEAM_ACCESS_TOKEN"]) {
    const key = process.env[variable]?.trim();
    if (!key) continue;
    try {
      const receipt = await withAdminRead(source, key, census);
      console.log("CONNECTOR_CENSUS=" + JSON.stringify(receipt));
      complete = receipt.gaps.length === 0;
      break;
    } catch {
      console.error("The source read could not start with " + variable);
    }
  }
  if (!complete) process.exitCode = 1;
}
