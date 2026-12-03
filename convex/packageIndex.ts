import { v, type Infer } from "convex/values";
import { connectorIdentity } from "./model/connectorIdentity";
import { internal } from "./_generated/api";
import { internalAction, internalMutation, query, type QueryCtx } from "./_generated/server";

const conventions = [
  { prefix: "jive-abstract-", kind: "abstraction" },
  { prefix: "jive-connector-", kind: "connector" },
  { prefix: "jive-agentic-workflow-", kind: "workflow" },
] as const;

export const packageKind = v.union(...conventions.map(({ kind }) => v.literal(kind)));
const indexedPackage = v.object({
  name: v.string(),
  kind: packageKind,
  firstSeenAt: v.number(),
  npmUrl: v.string(),
  displayName: v.optional(v.string()),
});

const indexedConnectorIdentities = {
  "jive-connector-backend-host-convex": connectorIdentity.backendHostConvex,
  "jive-connector-compute-digitalocean": connectorIdentity.computeDigitalOcean,
  "jive-connector-domain-host-cloudflare": connectorIdentity.domainHostCloudflare,
  "jive-connector-git-host-github": connectorIdentity.gitHostGithub,
  "jive-connector-package-registry-npm": connectorIdentity.packageRegistryNpm,
  "jive-connector-static-site-host-github-pages": connectorIdentity.staticSiteHostGithubPages,
  "jive-connector-task-board-jira": connectorIdentity.taskBoardJira,
} satisfies Record<string, { readonly name: string }>;

const replication = "https://replicate.npmjs.com/registry/_all_docs";
const pageSize = 100;

export function kindOfPublicPackage(name: string) {
  return conventions.find(({ prefix }) => name.startsWith(prefix) && name.length > prefix.length)?.kind;
}

export function packageKindNamed(value: string): Infer<typeof packageKind> | undefined {
  return conventions.find(({ kind }) => kind === value)?.kind;
}

export async function readPackageNames({ db, kind }: {
  db: QueryCtx["db"];
  kind?: Infer<typeof packageKind>;
}) {
  const names = db.query("publicPackageNames");
  const entries = kind === undefined
    ? await names.withIndex("by_name").collect()
    : await names.withIndex("by_kind_and_name", (q) => q.eq("kind", kind)).collect();
  return entries.map(({ name, kind, firstSeenAt }) => {
    const identity = Object.hasOwn(indexedConnectorIdentities, name)
      ? indexedConnectorIdentities[name as keyof typeof indexedConnectorIdentities] : undefined;
    return {
      name, kind, firstSeenAt, npmUrl: "https://www.npmjs.com/package/" + encodeURIComponent(name),
      ...(identity === undefined ? {} : { displayName: identity.name }),
    };
  });
}

export const list = query({
  args: { kind: v.optional(packageKind) },
  returns: v.array(indexedPackage),
  handler: ({ db }, args) => readPackageNames({ db, ...args }),
});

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
      const kind = kindOfPublicPackage(name);
      if (kind === undefined) continue;
      const existing = await ctx.db.query("publicPackageNames").withIndex("by_name", (q) => q.eq("name", name)).unique();
      if (existing !== null) continue;
      await ctx.db.insert("publicPackageNames", { name, kind, firstSeenAt });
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
    for (const { prefix } of conventions) {
      for await (const names of namesInRange(prefix)) {
        added += await ctx.runMutation(internal.packageIndex.insertNewNames, { names, firstSeenAt });
      }
    }
    return added;
  },
});
