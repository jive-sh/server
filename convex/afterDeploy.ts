import { v } from "convex/values";
import { Option } from "effect";
import { internal } from "./_generated/api";
import { internalAction, type ActionCtx } from "./_generated/server";
import { orgDnsConfig } from "./model/orgDns";

const MAX_UUID_BACKFILL_BATCHES = 10;

async function drainMissingOrgUuids(ctx: Pick<ActionCtx, "runMutation" | "scheduler">): Promise<number> {
  let backfilledOrgUuids = 0;
  let hasMore = false;
  for (let batch = 0; batch < MAX_UUID_BACKFILL_BATCHES; batch += 1) {
    const result = await ctx.runMutation(internal.organizations.backfillMissingUuids, {});
    backfilledOrgUuids += result.updated;
    hasMore = result.hasMore && result.updated > 0;
    if (!hasMore) break;
  }
  if (hasMore) {
    await ctx.scheduler.runAfter(0, internal.afterDeploy.continueUuidBackfill, {});
  }
  return backfilledOrgUuids;
}

/** Drains additional bounded batches of missing organization UUIDs when a deploy leaves more than one pass to backfill. */
export const continueUuidBackfill = internalAction({
  args: {},
  returns: v.null(),
  handler: async (ctx): Promise<void> => {
    await drainMissingOrgUuids(ctx);
  },
});

/**
 * The deploy's after-deploy step (`backend-convex.afterDeploy` in package.json): audits the provisioning rows
 * (`provisioningAudit.ts`), which fails the release on a stray one, idempotently backfills missing organization UUIDs
 * (`organizations:backfillMissingUuids`), schedules DNS reconciliation (`organizations:reconcileAllOrgDns`) when
 * Cloudflare DNS credentials are configured, and idempotently syncs Convex usage limits for all managed organizations
 * (`billing:syncAllOrganizationLimits`).
 */
export const run = internalAction({
  args: { sourceCommitSha: v.string(), environment: v.string() },
  returns: v.object({
    checkedProvisioningRows: v.number(),
    invalidProvisioningRows: v.number(),
    usageLimitsSynced: v.number(),
    usageLimitsFailed: v.number(),
    backfilledOrgUuids: v.number(),
    dnsReconcileScheduled: v.boolean(),
  }),
  handler: async (ctx, deploy) => {
    const audit = await ctx.runAction(internal.provisioningAudit.afterDeploy, deploy);
    const backfilledOrgUuids = await drainMissingOrgUuids(ctx);
    const dnsReconcileScheduled = Option.isSome(orgDnsConfig());
    if (dnsReconcileScheduled) {
      await ctx.scheduler.runAfter(0, internal.organizations.reconcileAllOrgDns, {});
    }
    const limits = await ctx.runAction(internal.billing.syncAllOrganizationLimits, {});
    return {
      ...audit,
      usageLimitsSynced: limits.synced,
      usageLimitsFailed: limits.failed,
      backfilledOrgUuids,
      dnsReconcileScheduled,
    };
  },
});
