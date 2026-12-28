import { v } from "convex/values";
import { internal } from "./_generated/api";
import { internalAction } from "./_generated/server";

/**
 * The deploy's after-deploy step (`backend-convex.afterDeploy` in package.json): audits the provisioning rows
 * (`provisioningAudit.ts`), which fails the release on a stray one, and idempotently syncs Convex usage limits for all
 * managed organizations (`billing:syncAllOrganizationLimits`).
 */
export const run = internalAction({
  args: { sourceCommitSha: v.string(), environment: v.string() },
  returns: v.object({
    checkedProvisioningRows: v.number(),
    invalidProvisioningRows: v.number(),
    usageLimitsSynced: v.number(),
    usageLimitsFailed: v.number(),
  }),
  handler: async (ctx, deploy) => {
    const audit = await ctx.runAction(internal.provisioningAudit.afterDeploy, deploy);
    const limits = await ctx.runAction(internal.billing.syncAllOrganizationLimits, {});
    return {
      ...audit,
      usageLimitsSynced: limits.synced,
      usageLimitsFailed: limits.failed,
    };
  },
});
