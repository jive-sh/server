import { v } from "convex/values";
import { internal } from "./_generated/api";
import { internalAction, internalMutation, type QueryCtx } from "./_generated/server";

const conventions = {
  connectorAbstract: { prefix: "jive-abstract-connector-", kind: "resource-provider-abstract" },
  providerAbstract: { prefix: "jive-abstract-resource-provider-", kind: "resource-provider-abstract" },
  abstract: { prefix: "jive-abstract-", kind: "abstract" },
  provider: { prefix: "jive-resource-provider-", kind: "resource-provider" },
  resourceConnector: { prefix: "jive-resource-connector-", kind: "resource-provider" },
  connector: { prefix: "jive-connector-", kind: "resource-provider" },
  workflow: { prefix: "jive-agentic-workflow-", kind: "workflow" },
  workforce: { prefix: "jive-agentic-workforce-", kind: "workforce" },
  skill: { prefix: "jive-agentic-skill-", kind: "skill" },
} as const;
const rules = Object.values(conventions);

export const packageKind = v.union(
  v.literal("abstract"), v.literal("resource-provider-abstract"), v.literal("resource-provider"),
  v.literal("workflow"), v.literal("workforce"), v.literal("skill"),
);

const replication = "https://replicate.npmjs.com/registry/_all_docs";
const pageSize = 100;
// A broad range covers its nested ranges too. Classify specific names before the general abstract prefix.
const ranges = rules.filter(({ prefix }) => !rules.some((rule) => rule.prefix !== prefix && prefix.startsWith(rule.prefix)));

function ruleFor(name: string) {
  const rule = rules.find(({ prefix }) => name.startsWith(prefix));
  return rule !== undefined && name.length > rule.prefix.length ? rule : undefined;
}

export const indexedConnectorCategory = v.object({ kind: v.string(), name: v.string(), packageName: v.string() });

export function mountedConnectorCategory(kind: string) {
  return connectorCategory(kind, conventions.connectorAbstract.prefix + kind);
}

function connectorCategory(kind: string, packageName: string) {
  return { kind, name: kind.charAt(0).toUpperCase() + kind.slice(1).replaceAll("-", " "), packageName };
}

export async function readIndexedConnectorCategories(db: QueryCtx["db"]) {
  const entries = await db.query("packageIndex")
    .withIndex("by_kind_and_name", (q) => q.eq("kind", "resource-provider-abstract")).collect();
  const categories = new Map<string, ReturnType<typeof connectorCategory>>();
  for (const { name } of entries) {
    const rule = ruleFor(name);
    if (rule?.kind !== "resource-provider-abstract") continue;
    const kind = name.slice(rule.prefix.length);
    if (/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(kind)) categories.set(kind, connectorCategory(kind, name));
  }
  return [...categories.values()];
}

/** Walk inclusive cursors through the terminal page, including when the registry returns a short page. */
async function* namesInRange(prefix: string): AsyncGenerator<string[]> {
  const end = prefix.slice(0, -1) + ".";
  let start = prefix;
  let continued = false;
  for (;;) {
    const url = new URL(replication);
    url.search = new URLSearchParams({
      startkey: JSON.stringify(start), endkey: JSON.stringify(end), inclusive_end: "false", limit: String(pageSize),
    }).toString();
    const response = await fetch(url, {
      headers: { "npm-replication-opt-in": "true" },
      signal: AbortSignal.timeout(15_000),
      redirect: "error",
    });
    if (!response.ok) throw new Error("npm name range " + prefix + " returned HTTP " + response.status);
    const page: { rows?: unknown } | null = await response.json();
    const rows = page?.rows;
    if (!Array.isArray(rows)) throw new Error("npm name range " + prefix + " was missing its rows");
    const names: string[] = [];
    let previous: string | undefined;
    for (const row of rows) {
      const id: unknown = row?.id;
      if (typeof id !== "string" || !id.startsWith(prefix) || id < start || (previous !== undefined && id <= previous)) {
        throw new Error("npm name range " + prefix + " returned keys outside its ordered range");
      }
      previous = id;
      if (id !== start) names.push(id);
    }
    if (names.length > 0) yield names;
    if (previous === undefined || (continued && previous === start)) return;
    start = previous;
    continued = true;
  }
}

export const insertNewNames = internalMutation({
  args: { names: v.array(v.string()), firstSeenAt: v.number() },
  returns: v.number(),
  handler: async (ctx, { names, firstSeenAt }) => {
    let added = 0;
    for (const name of names) {
      const rule = ruleFor(name);
      if (rule === undefined) continue;
      const existing = await ctx.db.query("packageIndex").withIndex("by_name", (q) => q.eq("name", name)).unique();
      if (existing !== null) continue;
      await ctx.db.insert("packageIndex", { name, kind: rule.kind, firstSeenAt });
      added++;
    }
    return added;
  },
});

export const refresh = internalAction({
  args: {},
  returns: v.number(),
  handler: async (ctx): Promise<number> => {
    const firstSeenAt = Date.now();
    let added = 0;
    for (const { prefix } of ranges) {
      for await (const names of namesInRange(prefix)) {
        added += await ctx.runMutation(internal.packageIndex.insertNewNames, { names, firstSeenAt });
      }
    }
    return added;
  },
});
