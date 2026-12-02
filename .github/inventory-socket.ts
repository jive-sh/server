import { BaseConvexClient } from "convex/browser";

const host = "https://adventurous-viper-740.convex.cloud";
const keys = [process.env.CONVEX_DEPLOY_KEY, process.env.CONVEX_TEAM_ACCESS_TOKEN];
const planned: Readonly<Record<string, ReadonlyArray<string>>> = JSON.parse(await Bun.stdin.text());
const results: Record<string, Record<string, number | null>> = {};
const diagnostics: Record<string, number> = {};
let mountedComponents: string[] = [];
let aggregates: Record<string, number> = {};
function record(key: string) { diagnostics[key] = (diagnostics[key] ?? 0) + 1; }

async function attempt(key: string) {
  type Pending = (found: unknown) => void;
  const pending = new Map<string, Pending>();
  const client = new BaseConvexClient(host, tokens => {
    for (const token of tokens) {
      const release = pending.get(token);
      if (!release) continue;
      try { release(client.localQueryResultByToken(token)); }
      catch { record("system query refused"); release(undefined); }
    }
  }, { unsavedChangesWarning: false, logger: false });
  client.setAdminAuth(key);
  const query = (path: string, args: Record<string, any>, componentPath = "") =>
    new Promise<unknown>(resolve => {
      const { queryToken, unsubscribe } = client.subscribe(path, args, { componentPath });
      const finish = (answer: unknown) => {
        clearTimeout(timer);
        pending.delete(queryToken);
        unsubscribe();
        resolve(answer);
      };
      const timer = setTimeout(() => { record("system query timed out"); finish(undefined); }, 4_500);
      pending.set(queryToken, finish);
    });
  try {
    const componentResult = await query("_system/frontend/components:list", {});
    const observations = Array.isArray(componentResult) ? componentResult : [];
    const mounts: string[] = observations.flatMap(row => typeof row?.path === "string" && row.path ? [row.path] : []);
    if (!observations.length) return false;
    mountedComponents = mounts.sort();
    const membership = await query("organizations:membershipCounts", {});
    if (membership && typeof membership === "object") {
      aggregates = Object.fromEntries(Object.entries(membership).filter(([, value]) => typeof value === "number"));
    }
    for (const scope of new Set([...Object.keys(planned), ...mounts])) {
      const names = new Set(planned[scope] ?? []);
      const value = await query("_system/cli/tables", { paginationOpts: { numItems: 100, cursor: null } }, scope) as
        | { page?: Array<{ name: string }>; isDone?: boolean } | undefined;
      for (const row of value?.page ?? []) if (typeof row.name === "string") names.add(row.name);
      if (value?.isDone !== true) record("incomplete table listing");
      const namespace = results[scope || "root"] ??= {};
      // The client query token omits the component path. Keep each scope in its own batch.
      await Promise.all([...names].map(async table => {
        const value = await query("_system/cli/tableSize:default", { tableName: table }, scope);
        const count = typeof value === "bigint" ? Number(value) : value;
        namespace[table] = typeof count === "number" && Number.isSafeInteger(count) && count >= 0 ? count : null;
      }));
      if (scope === "computeDigitalOcean" && namespace._storage === null) {
        let cursor: string | null = null;
        let count = 0;
        for (let page = 0; page < 8; page++) {
          const value = await query("_system/cli/tableData", { table: "_storage", order: "asc",
            paginationOpts: { cursor, numItems: 50 } }, scope) as
            | { page?: unknown[]; isDone?: boolean; continueCursor?: string } | undefined;
          if (!Array.isArray(value?.page)) break;
          count += value.page.length;
          if (value.isDone) { namespace._storage = count; break; }
          if (typeof value.continueCursor !== "string" || cursor === value.continueCursor) break;
          cursor = value.continueCursor;
        }
      }
    }
    return true;
  } finally {
    await client.close();
  }
}
for (const candidate of keys) {
  if (candidate && await attempt(candidate.trim())) break;
}
console.log(JSON.stringify({ counts: results, diagnostics, mountedComponents, aggregates }));
