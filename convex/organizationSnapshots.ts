import { Option } from "effect";
import { v, type Infer } from "convex/values";
import { internal } from "./_generated/api";
import { internalAction, internalMutation } from "./_generated/server";
import { readCurrentMonthUsage, usageReader } from "./model/convexDeploymentUsage";
import { billingOf } from "./model/organizationBilling";
import { readWorkflows, organizationWorkflows } from "./model/organizationWorkflows";
import { snapshotTarget, snapshotBilling, utcMonth } from "./model/organizationSnapshot";
import { sameSnapshotTarget } from "./model/beforeOption";

const kind = v.union(v.literal("workflows"), v.literal("billing"));

/** Capture the binding before each provider request. Clear an expired billing period before waiting on Convex. */
export const targets = internalMutation({
  args: { kind, team: v.number() },
  returns: v.array(v.object({ organizationId: v.id("organizations"), target: snapshotTarget })),
  handler: async (ctx, { kind, team }) => {
    const now = Date.now();
    const month = utcMonth(now);
    const eligible = (await ctx.db.query("organizations").collect()).flatMap(({ _id, convexServer }) =>
      convexServer?.hosting === "managed" && convexServer.team === team
        ? [{ organizationId: _id, target: { url: convexServer.url, team } }] : []);
    if (kind === "billing") {
      for (const { organizationId, target } of eligible) {
        const row = await ctx.db.query("organizationSnapshots").withIndex("by_organization", q => q.eq("organizationId", organizationId)).unique();
        if (row?.billing && sameSnapshotTarget({ hosting: "managed", ...target }, row.billing.target) && row.billing.month !== month) {
          await ctx.db.patch(row._id, { billing: { target, month, sampledAt: month, value: { status: "unavailable" } } });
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
    const organization = await ctx.db.get(organizationId);
    if (!sameSnapshotTarget(organization?.convexServer, target)) return null;
    if (reading.kind === "billing" && reading.month !== utcMonth(Date.now())) return null;
    const row = await ctx.db.query("organizationSnapshots").withIndex("by_organization", q => q.eq("organizationId", organizationId)).unique();
    const previous = row?.[reading.kind];
    if (previous && sameSnapshotTarget(organization?.convexServer, previous.target) && previous.sampledAt > sampledAt) return null;
    const fields = reading.kind === "billing"
      ? { billing: { target, sampledAt, month: reading.month, value: reading.value } }
      : { workflows: { target, sampledAt, value: reading.value } };
    if (row) await ctx.db.patch(row._id, fields);
    else await ctx.db.insert("organizationSnapshots", { organizationId, ...fields });
    return null;
  },
});

export const refresh = internalAction({
  args: { kind },
  returns: v.null(),
  handler: async (ctx, { kind }): Promise<null> => {
    const reader = usageReader();
    if (Option.isNone(reader)) return null;
    const { team, token } = reader.value;
    const targets: Array<{ organizationId: Infer<typeof sample.organizationId>; target: Infer<typeof snapshotTarget> }> =
      await ctx.runMutation(internal.organizationSnapshots.targets, { kind, team });
    for (const { organizationId, target } of targets) {
      const sampledAt = Date.now();
      const request = { deploymentUrl: target.url, token };
      if (kind === "workflows") {
        const value = await readWorkflows({ url: target.url, token });
        await ctx.runMutation(internal.organizationSnapshots.publish, { reading: { kind, organizationId, target, sampledAt, value } });
      } else {
        const month = utcMonth(sampledAt);
        const value = await readCurrentMonthUsage(request).then(
          usage => billingOf({ usage, now: sampledAt }),
          () => ({ status: "unavailable" as const }),
        );
        if (month === utcMonth(Date.now())) {
          await ctx.runMutation(internal.organizationSnapshots.publish, { reading: { kind, organizationId, target, sampledAt, month, value } });
        }
      }
    }
    return null;
  },
});
