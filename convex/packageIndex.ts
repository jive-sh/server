import { v, type Infer } from "convex/values";
import { Array as Arr, Option, Result, Schema } from "effect";
import { internal } from "./_generated/api";
import { internalAction, internalMutation, internalQuery, query, type DatabaseReader } from "./_generated/server";
import { isConvexPackageIndexerDisabled } from "./model/deploymentVariables";
import { sha256Hex } from "./model/tokens";

const conventions = [
  { prefix: "jive-abstract-", kind: "abstraction" },
  { prefix: "jive-connector-", kind: "connector" },
  { prefix: "jive-resource-provider-", kind: "resource-provider" },
  { prefix: "jive-agentic-workflow-", kind: "workflow" },
] as const;

export const packageKinds = conventions.map(({ kind }) => kind);
export const packageKind = v.union(...conventions.map(({ kind }) => v.literal(kind)));
type PackageKind = Infer<typeof packageKind>;
const indexedPackage = v.object({
  name: v.string(),
  kind: packageKind,
  firstSeenAt: v.number(),
  npmUrl: v.string(),
});

const replication = "https://replicate.npmjs.com/registry/_all_docs";
const pageSize = 100;

/** The kind of package a public npm name marks it as; none for a name of no Jive convention. */
export const kindOfPublicPackage = (name: string): Option.Option<PackageKind> =>
  Option.map(
    Arr.findFirst(conventions, ({ prefix }) => name.startsWith(prefix) && name.length > prefix.length),
    ({ kind }) => kind,
  );

/** The kind a caller names; none for text that is no kind. */
export const packageKindNamed = (value: string): Option.Option<PackageKind> => Arr.findFirst(packageKinds, (kind) => kind === value);

/** The indexed packages in name order, of one kind or of every kind. */
export async function readPackageNames({ db, maybeKind }: { readonly db: DatabaseReader; readonly maybeKind: Option.Option<PackageKind> }) {
  const entries = Option.isNone(maybeKind)
    ? await db.query("publicPackageNames").withIndex("by_name").take(2048)
    : await db
        .query("publicPackageNames")
        .withIndex("by_kind_and_name", (q) => q.eq("kind", maybeKind.value))
        .take(2048);
  return entries.map(({ name, kind, firstSeenAt }) => ({
    name,
    kind,
    firstSeenAt,
    npmUrl: "https://www.npmjs.com/package/" + encodeURIComponent(name),
  }));
}

export const list = query({
  args: { kind: v.optional(packageKind) },
  returns: v.array(indexedPackage),
  handler: ({ db }, args) => readPackageNames({ db, maybeKind: Option.fromUndefinedOr(args.kind) }),
});

const NamePage = Schema.Struct({ rows: Schema.Array(Schema.Unknown) });
const NameRow = Schema.Struct({ id: Schema.String });

/** The names of one page of a range, checked: each has the prefix, starts at `start` or later, and comes after the one before it. */
function namesOnPage(page: unknown, { prefix, start }: { readonly prefix: string; readonly start: string }): ReadonlyArray<string> {
  const outOfRange = () => new Error("npm name range " + prefix + " returned keys outside its ordered range");
  const rows = Schema.decodeUnknownResult(NamePage)(page);
  if (Result.isFailure(rows)) throw new Error("npm name range " + prefix + " was missing its rows");
  const names = rows.success.rows.map((row) => Option.getOrThrowWith(Schema.decodeUnknownOption(NameRow)(row), outOfRange).id);
  const isOrdered = names.every(
    (name, index) =>
      name.startsWith(prefix) && name >= start && Option.match(Arr.get(names, index - 1), { onNone: () => true, onSome: (previous) => name > previous }),
  );
  if (!isOrdered) throw outOfRange();
  return names;
}

/** Walk inclusive cursors through the terminal page, including when the registry returns a short page. */
async function* namesInRange(prefix: string): AsyncGenerator<string[]> {
  const end = prefix.slice(0, -1) + ".";
  let start = prefix;
  let continued = false;
  for (;;) {
    const url = new URL(replication);
    url.search = new URLSearchParams({
      startkey: JSON.stringify(start),
      endkey: JSON.stringify(end),
      inclusive_end: "false",
      limit: String(pageSize),
    }).toString();
    const response = await fetch(url, {
      headers: { "npm-replication-opt-in": "true" },
      signal: AbortSignal.timeout(15_000),
      redirect: "error",
    });
    if (!response.ok) throw new Error("npm name range " + prefix + " returned HTTP " + response.status);
    const found = namesOnPage(await response.json(), { prefix, start });
    // The page a cursor starts at begins with the cursor itself.
    const names = found.filter((name) => name !== start);
    if (names.length > 0) yield names;
    const maybeLast = Arr.last(found);
    if (Option.isNone(maybeLast) || (continued && maybeLast.value === start)) return;
    start = maybeLast.value;
    continued = true;
  }
}

export const insertNewNames = internalMutation({
  args: { names: v.array(v.string()), firstSeenAt: v.number() },
  returns: v.number(),
  handler: async (ctx, { names, firstSeenAt }) => {
    let added = 0;
    for (const name of names) {
      const maybeKind = kindOfPublicPackage(name);
      if (Option.isNone(maybeKind)) continue;
      if (
        Option.isSome(
          Option.fromNullOr(
            await ctx.db
              .query("publicPackageNames")
              .withIndex("by_name", (q) => q.eq("name", name))
              .unique(),
          ),
        )
      )
        continue;
      await ctx.db.insert("publicPackageNames", { name, kind: maybeKind.value, firstSeenAt });
      added++;
    }
    return added;
  },
});

/** The fingerprint of the names the last complete walk stored; none before the first. */
export const storedNamesSha256 = internalQuery({
  args: {},
  returns: v.union(v.string(), v.null()),
  handler: async ({ db }) =>
    Option.match(Option.fromNullOr(await db.query("packageIndexFingerprint").withIndex("by_creation_time").first()), {
      onNone: () => {},
      onSome: ({ namesSha256 }) => namesSha256,
    }),
});

/**
 * Removes every indexed name not in `listed`, the names one complete walk of npm found, records `namesSha256` as the
 * fingerprint of the names now stored, and answers the names it removed.
 */
export const removeNamesNoLongerListed = internalMutation({
  args: { listed: v.array(v.string()), namesSha256: v.string() },
  returns: v.array(v.string()),
  handler: async (ctx, { listed, namesSha256 }) => {
    const maybeFingerprint = Option.fromNullOr(await ctx.db.query("packageIndexFingerprint").withIndex("by_creation_time").first());
    if (Option.isSome(maybeFingerprint)) await ctx.db.patch(maybeFingerprint.value._id, { namesSha256 });
    else await ctx.db.insert("packageIndexFingerprint", { namesSha256 });
    const stillListed = new Set(listed);
    const removed: Array<string> = [];
    let maybeAfter = Option.none<string>();
    for (;;) {
      const page = await ctx.db
        .query("publicPackageNames")
        .withIndex("by_name", (q) => Option.match(maybeAfter, { onNone: () => q, onSome: (after) => q.gt("name", after) }))
        .take(512);
      if (page.length === 0) break;
      for (const row of page) {
        if (!stillListed.has(row.name)) {
          await ctx.db.delete(row._id);
          removed.push(row.name);
        }
      }
      const maybeLast = Arr.last(page);
      if (Option.isNone(maybeLast) || page.length < 512) break;
      maybeAfter = Option.some(maybeLast.value.name);
    }
    return removed;
  },
});

export const refresh = internalAction({
  args: {},
  returns: v.number(),
  handler: async (ctx): Promise<number> => {
    if (isConvexPackageIndexerDisabled()) return 0;
    const firstSeenAt = Date.now();
    const pages: Array<Array<string>> = [];
    for (const { prefix } of conventions) {
      for await (const names of namesInRange(prefix)) pages.push(names);
    }
    // A walk that failed part way threw above, so everything below sees every range read to its end.
    const listed = pages.flat();
    const namesSha256 = await sha256Hex(JSON.stringify([...listed].sort()));
    if (Option.contains(Option.fromNullOr(await ctx.runQuery(internal.packageIndex.storedNamesSha256, {})), namesSha256)) return 0;
    let added = 0;
    for (const names of pages) added += await ctx.runMutation(internal.packageIndex.insertNewNames, { names, firstSeenAt });
    // npm's _all_docs stops listing a package once it is unpublished.
    const removed = await ctx.runMutation(internal.packageIndex.removeNamesNoLongerListed, { listed, namesSha256 });
    if (removed.length > 0) console.log(`Removed from the package index because npm no longer lists them: ${removed.join(", ")}`);
    return added;
  },
});
