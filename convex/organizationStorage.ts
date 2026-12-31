import { v, type Infer } from "convex/values";
import { Effect, Option, Result } from "effect";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { internalAction, internalMutation, type DatabaseReader } from "./_generated/server";
import { usageReader } from "./model/convexDeploymentUsage";
import { productionDeploymentOf, projectWithSlug, type ConvexProject, type ManagementApi } from "./model/convexManagementApi";
import { jiveTeamApi, JIVE_SERVER_PROJECT, type ConvexServer } from "./model/convexServers";
import { CONVEX_DASHBOARD_API_URL, readProjectStorage, type ProjectStorage, type StorageFigure, type StorageKind } from "./model/convexStorageUsage";
import { optionalField } from "./model/optionalField";
import { isTargetOf, snapshotTarget } from "./model/organizationSnapshot";
import { dashboardUsageAccessOutcome, storageFigure } from "./model/organizationStorage";

/**
 * Each managed organization's storage, read from Convex's dashboard usage endpoint (`model/convexStorageUsage.ts`) at
 * most once an hour, and whether that endpoint accepts Jive's team access token (`model/organizationStorage.ts`).
 */

/** What Convex last measured of the organization's server; none before the first read, or after its server changed. */
export async function storageOf(
  db: DatabaseReader,
  input: { readonly organizationId: Id<"organizations">; readonly maybeServer: Option.Option<ConvexServer> },
): Promise<Option.Option<ProjectStorage>> {
  const maybeRow = Option.fromNullOr(
    await db
      .query("organizationStorage")
      .withIndex("by_organization", (q) => q.eq("organizationId", input.organizationId))
      .unique(),
  );
  const maybeCurrent = Option.filter(maybeRow, ({ target }) => isTargetOf(input.maybeServer, target));
  return Option.map(maybeCurrent, (row) => ({
    database: Option.fromUndefinedOr(row.database),
    file: Option.fromUndefinedOr(row.file),
    search: Option.fromUndefinedOr(row.search),
  }));
}

const storageFigures = v.object({ database: v.optional(storageFigure), file: v.optional(storageFigure), search: v.optional(storageFigure) });
const KINDS: ReadonlyArray<StorageKind> = ["database", "file", "search"];
function figureText(kind: StorageKind, maybeFigure: Option.Option<StorageFigure>): string {
  return Option.match(maybeFigure, { onNone: () => `${kind}:none`, onSome: ({ bytes, measuredOn }) => `${kind}:${bytes}@${measuredOn}` });
}
/** The figures as one comparable string: each kind's bytes and day, or none. */
const figuresKey = (figures: Infer<typeof storageFigures>): string => KINDS.map((kind) => figureText(kind, Option.fromUndefinedOr(figures[kind]))).join(" ");

/** Records the figures read from `target` while it is still the organization's server, writing only when one changed. */
export const record = internalMutation({
  args: { organizationId: v.id("organizations"), target: snapshotTarget, storage: storageFigures },
  returns: v.null(),
  handler: async (ctx, { organizationId, target, storage }) => {
    const maybeServer = Option.flatMapNullishOr(Option.fromNullOr(await ctx.db.get(organizationId)), (organization) => organization.convexServer);
    if (!isTargetOf(maybeServer, target)) return;
    const maybeRow = Option.fromNullOr(
      await ctx.db
        .query("organizationStorage")
        .withIndex("by_organization", (q) => q.eq("organizationId", organizationId))
        .unique(),
    );
    const fields = { organizationId, target, ...storage };
    if (Option.isNone(maybeRow)) {
      await ctx.db.insert("organizationStorage", fields);
      return;
    }
    const row = maybeRow.value;
    const isUnchanged = row.target.url === target.url && row.target.team === target.team && figuresKey(row) === figuresKey(storage);
    if (!isUnchanged) await ctx.db.replace(row._id, fields);
  },
});

/** Records how the dashboard usage endpoint answered this hour's read. */
export const recordAccess = internalMutation({
  args: { checkedAt: v.number(), outcome: dashboardUsageAccessOutcome },
  returns: v.null(),
  handler: async (ctx, fields) => {
    const maybeRow = Option.fromNullOr(await ctx.db.query("convexDashboardUsageAccess").withIndex("by_creation_time").first());
    if (Option.isNone(maybeRow)) await ctx.db.insert("convexDashboardUsageAccess", fields);
    else await ctx.db.replace(maybeRow.value._id, fields);
  },
});

const storageTarget = v.object({ organizationId: v.id("organizations"), name: v.string(), target: snapshotTarget });

type AccessOutcome = Infer<typeof dashboardUsageAccessOutcome>;
/** A refusal outranks a failure, which outranks an acceptance, so the record says the worst of the hour's answers. */
const RANK: Readonly<Record<AccessOutcome["status"], number>> = { accepted: 0, failed: 1, refused: 2 };
function worse(maybeOutcome: Option.Option<AccessOutcome>, next: AccessOutcome): AccessOutcome {
  return Option.match(maybeOutcome, { onNone: () => next, onSome: (outcome) => (RANK[next.status] > RANK[outcome.status] ? next : outcome) });
}

/** The organization's project in Jive's team, when its production deployment is the recorded server. */
async function projectOf(
  api: ManagementApi,
  input: { readonly team: number; readonly name: string; readonly url: string },
): Promise<Option.Option<ConvexProject>> {
  const maybeProject = await projectWithSlug(api, { team: input.team, slug: input.name });
  if (Option.isNone(maybeProject)) return Option.none();
  const maybeDeployment = await productionDeploymentOf(api, { project: maybeProject.value, maybeUrl: Option.some(input.url), maybeReference: Option.none() });
  return Option.as(maybeDeployment, maybeProject.value);
}

// The Management API's errors name the call and its status only, never the token.
const failureText = (cause: unknown): string => (cause instanceof Error ? cause.message : "unknown error");

/**
 * Reads each organization's storage from Convex and records it, then records how the endpoint answered. An organization
 * whose project isn't found in Jive's team with the recorded server as its production deployment is skipped. The first
 * refusal ends the read, since the token is refused for every project.
 */
export const refresh = internalAction({
  args: { targets: v.array(storageTarget) },
  returns: v.null(),
  handler: async (ctx, { targets }): Promise<void> => {
    const maybeReader = usageReader();
    if (Option.isNone(maybeReader)) return;
    const { team, token } = maybeReader.value;
    const api = jiveTeamApi();
    let maybeOutcome: Option.Option<AccessOutcome> = Option.none();
    for (const { organizationId, name, target } of targets) {
      if (target.team !== team || name === JIVE_SERVER_PROJECT) continue;
      const found = await projectOf(api, { team, name, url: target.url }).then(Result.succeed, (cause: unknown) => Result.fail(failureText(cause)));
      if (Result.isFailure(found)) {
        await Effect.runPromise(Effect.logWarning(`No storage figures for organization "${name}": ${found.failure}`));
        continue;
      }
      const maybeProject = found.success;
      if (Option.isNone(maybeProject)) continue;
      const reading = readProjectStorage({ apiUrl: CONVEX_DASHBOARD_API_URL, team, project: maybeProject.value.id, token, now: Date.now() });
      const read = await Effect.runPromise(Effect.result(reading));
      if (Result.isSuccess(read)) {
        maybeOutcome = Option.some(worse(maybeOutcome, { status: "accepted" }));
        const { database, file, search } = read.success;
        await ctx.runMutation(internal.organizationStorage.record, {
          organizationId,
          target,
          storage: { ...optionalField("database", database), ...optionalField("file", file), ...optionalField("search", search) },
        });
        continue;
      }
      const error = read.failure;
      await Effect.runPromise(Effect.logWarning(`No storage figures for organization "${name}": ${error.message}`));
      if (error._tag === "DashboardUsageRefused") {
        maybeOutcome = Option.some(worse(maybeOutcome, { status: "refused", httpStatus: error.status }));
        break;
      }
      maybeOutcome = Option.some(worse(maybeOutcome, { status: "failed", reason: error.reason }));
    }
    if (Option.isSome(maybeOutcome)) {
      await Effect.runPromise(Effect.log(`Convex's dashboard usage endpoint, asked with Jive's team access token: ${JSON.stringify(maybeOutcome.value)}`));
      await ctx.runMutation(internal.organizationStorage.recordAccess, { checkedAt: Date.now(), outcome: maybeOutcome.value });
    }
  },
});
