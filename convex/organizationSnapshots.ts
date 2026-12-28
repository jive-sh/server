import { Option } from "effect";
import { v, type Infer } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { internalAction, internalMutation, type DatabaseReader } from "./_generated/server";
import { readCurrentMonthUsage, usageReader } from "./model/convexDeploymentUsage";
import { managedServerOf } from "./model/convexServers";
import { billingOf } from "./model/organizationBilling";
import { readWorkflows, organizationWorkflows } from "./model/organizationWorkflows";
import { isTargetOf, snapshotTarget, snapshotBilling, utcMonth } from "./model/organizationSnapshot";

const kind = v.union(v.literal("workflows"), v.literal("billing"));

/** What was last read from the organization's server; none before its first read. */
export const snapshotOf = async (db: DatabaseReader, organizationId: Id<"organizations">): Promise<Option.Option<Doc<"organizationSnapshots">>> =>
  Option.fromNullOr(
    await db
      .query("organizationSnapshots")
      .withIndex("by_organization", (q) => q.eq("organizationId", organizationId))
      .unique(),
  );

/** Capture the binding before each provider request. Clear an expired billing period before waiting on Convex. */
export const targets = internalMutation({
  args: { kind, team: v.number() },
  returns: v.array(v.object({ organizationId: v.id("organizations"), target: snapshotTarget })),
  handler: async (ctx, { kind, team }) => {
    const month = utcMonth(Date.now());
    const organizations = await ctx.db
      .query("organizations")
      .withIndex("by_hosting_and_team", (q) => q.eq("convexServer.hosting", "managed").eq("convexServer.team", team))
      .take(1024);
    const eligible = organizations.flatMap((organization) => {
      const maybeServer = Option.filter(managedServerOf(Option.fromUndefinedOr(organization.convexServer)), (server) => server.team === team);
      return Option.toArray(Option.map(maybeServer, ({ url }) => ({ organizationId: organization._id, target: { url, team } })));
    });
    if (kind === "billing") {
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
    }
    return eligible;
  },
});

const sample = { organizationId: v.id("organizations"), target: snapshotTarget, sampledAt: v.number() };
const reading = v.union(
  v.object({ ...sample, kind: v.literal("workflows"), value: organizationWorkflows }),
  v.object({ ...sample, kind: v.literal("billing"), month: v.number(), value: snapshotBilling }),
);

/** Recheck the binding and discard out-of-order or crossed-period responses. */
export const publish = internalMutation({
  args: { reading },
  returns: v.null(),
  handler: async (ctx, { reading }) => {
    const { organizationId, target, sampledAt } = reading;
    const maybeServer = Option.flatMapNullishOr(Option.fromNullOr(await ctx.db.get(organizationId)), (organization) => organization.convexServer);
    if (!isTargetOf(maybeServer, target)) return;
    if (reading.kind === "billing" && reading.month !== utcMonth(Date.now())) return;
    const maybeRow = await snapshotOf(ctx.db, organizationId);
    const maybePrevious = Option.flatMapNullishOr(maybeRow, (row) => row[reading.kind]);
    if (Option.exists(maybePrevious, (previous) => isTargetOf(maybeServer, previous.target) && previous.sampledAt > sampledAt)) return;
    const fields =
      reading.kind === "billing"
        ? { billing: { target, sampledAt, month: reading.month, value: reading.value } }
        : { workflows: { target, sampledAt, value: reading.value } };
    if (Option.isSome(maybeRow)) await ctx.db.patch(maybeRow.value._id, fields);
    else await ctx.db.insert("organizationSnapshots", { organizationId, ...fields });
  },
});

export const refresh = internalAction({
  args: { kind },
  returns: v.null(),
  handler: async (ctx, { kind }): Promise<void> => {
    const maybeReader = usageReader();
    if (Option.isNone(maybeReader)) return;
    const { team, token } = maybeReader.value;
    const targets: Array<{ organizationId: Infer<typeof sample.organizationId>; target: Infer<typeof snapshotTarget> }> = await ctx.runMutation(
      internal.organizationSnapshots.targets,
      { kind, team },
    );
    for (const { organizationId, target } of targets) {
      const sampledAt = Date.now();
      if (kind === "workflows") {
        const value = await readWorkflows({ url: target.url, token });
        await ctx.runMutation(internal.organizationSnapshots.publish, { reading: { kind, organizationId, target, sampledAt, value } });
      } else {
        const month = utcMonth(sampledAt);
        const value = await readCurrentMonthUsage({ deploymentUrl: target.url, token }).then(
          (usage) => billingOf({ usage, now: sampledAt }),
          () => ({ status: "unavailable" as const }),
        );
        if (month === utcMonth(Date.now())) {
          await ctx.runMutation(internal.organizationSnapshots.publish, { reading: { kind, organizationId, target, sampledAt, month, value } });
        }
      }
    }
  },
});
