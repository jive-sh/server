import { Option, Schema } from "effect";
import { v, type Infer } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { internalAction, internalMutation, type DatabaseReader } from "./_generated/server";
import { readCurrentMonthUsage, usageReader } from "./model/convexDeploymentUsage";
import { managedServerOf } from "./model/convexServers";
import { billingOf } from "./model/organizationBilling";
import { isTargetOf, snapshotBilling, snapshotTarget, utcMonth } from "./model/organizationSnapshot";
import { isStorageReadDue } from "./model/organizationStorage";

const PAGE_SIZE = 64;
const encodeCursor = Schema.encodeSync(Schema.Struct({ cursor: Schema.OptionFromNullOr(Schema.String) }));

/** What was last read from the organization's server; none before its first read. */
export const snapshotOf = async (db: DatabaseReader, organizationId: Id<"organizations">): Promise<Option.Option<Doc<"organizationSnapshots">>> =>
  Option.fromNullOr(
    await db
      .query("organizationSnapshots")
      .withIndex("by_organization", (q) => q.eq("organizationId", organizationId))
      .unique(),
  );

const targetEntry = v.object({ organizationId: v.id("organizations"), name: v.string(), target: snapshotTarget });
const targetPage = v.object({
  targets: v.array(targetEntry),
  cursor: v.union(v.string(), v.null()),
});

/** Capture one page of managed bindings before provider requests. Clear an expired billing period before waiting on Convex. */
export const targetsPage = internalMutation({
  args: { team: v.number(), cursor: v.union(v.string(), v.null()) },
  returns: targetPage,
  handler: async (ctx, args) => {
    const { team, ...start } = args;
    const month = utcMonth(Date.now());
    const page = await ctx.db
      .query("organizations")
      .withIndex("by_hosting_and_team", (q) => q.eq("convexServer.hosting", "managed").eq("convexServer.team", team))
      .paginate({ ...start, numItems: PAGE_SIZE });
    const eligible = page.page.flatMap((organization) => {
      const maybeServer = Option.filter(managedServerOf(Option.fromUndefinedOr(organization.convexServer)), (server) => server.team === team);
      return Option.toArray(Option.map(maybeServer, ({ url }) => ({ organizationId: organization._id, name: organization.name, target: { url, team } })));
    });
    for (const { organizationId, target } of eligible) {
      const maybeRow = await snapshotOf(ctx.db, organizationId);
      const isOver = Option.exists(
        Option.flatMapNullishOr(maybeRow, (row) => row.billing),
        (billing) => billing.target.url === target.url && billing.target.team === target.team && billing.month !== month,
      );
      if (Option.isSome(maybeRow) && isOver) {
        await ctx.db.patch(maybeRow.value._id, { billing: { target, month, sampledAt: month, value: { status: "unavailable" } } });
      }
    }
    return { targets: eligible, ...encodeCursor({ cursor: page.isDone ? Option.none() : Option.some(page.continueCursor) }) };
  },
});

const billingReading = v.object({
  kind: v.literal("billing"),
  organizationId: v.id("organizations"),
  target: snapshotTarget,
  sampledAt: v.number(),
  month: v.number(),
  value: snapshotBilling,
});

/** Recheck the binding and discard out-of-order or crossed-period billing responses. */
export const publish = internalMutation({
  args: { reading: billingReading },
  returns: v.null(),
  handler: async (ctx, { reading }) => {
    const { organizationId, target, sampledAt, month, value } = reading;
    const maybeServer = Option.flatMapNullishOr(Option.fromNullOr(await ctx.db.get(organizationId)), (organization) => organization.convexServer);
    if (!isTargetOf(maybeServer, target)) return;
    if (month !== utcMonth(Date.now())) return;
    const maybeRow = await snapshotOf(ctx.db, organizationId);
    const maybePrevious = Option.flatMapNullishOr(maybeRow, (row) => row.billing);
    if (Option.exists(maybePrevious, (previous) => isTargetOf(maybeServer, previous.target) && previous.sampledAt > sampledAt)) return;
    const fields = { billing: { target, sampledAt, month, value } };
    if (Option.isSome(maybeRow)) await ctx.db.patch(maybeRow.value._id, fields);
    else await ctx.db.insert("organizationSnapshots", { organizationId, ...fields });
  },
});

/**
 * Refresh current-month billing snapshots for every managed organization in Jive's Convex team. The first run of each UTC
 * hour also starts `organizationStorage:refresh` for the same organizations, so storage is read hourly with no read of
 * its own.
 */
export const refresh = internalAction({
  args: {},
  returns: v.null(),
  handler: async (ctx): Promise<void> => {
    const maybeReader = usageReader();
    if (Option.isNone(maybeReader)) return;
    const { team, token } = maybeReader.value;
    const isStorageDue = isStorageReadDue(Date.now());
    const storageTargets: Array<Infer<typeof targetEntry>> = [];
    let maybeCursor: Option.Option<string> = Option.none();
    do {
      const page: Infer<typeof targetPage> = await ctx.runMutation(internal.organizationSnapshots.targetsPage, {
        team,
        ...encodeCursor({ cursor: maybeCursor }),
      });
      storageTargets.push(...page.targets);
      for (const { organizationId, target } of page.targets) {
        const sampledAt = Date.now();
        const month = utcMonth(sampledAt);
        const value = await readCurrentMonthUsage({ deploymentUrl: target.url, token }).then(
          (usage) => billingOf({ usage, now: sampledAt }),
          () => ({ status: "unavailable" as const }),
        );
        if (month === utcMonth(Date.now())) {
          await ctx.runMutation(internal.organizationSnapshots.publish, {
            reading: { kind: "billing", organizationId, target, sampledAt, month, value },
          });
        }
      }
      maybeCursor = Option.fromNullOr(page.cursor);
    } while (Option.isSome(maybeCursor));
    if (isStorageDue && storageTargets.length > 0) await ctx.scheduler.runAfter(0, internal.organizationStorage.refresh, { targets: storageTargets });
  },
});
