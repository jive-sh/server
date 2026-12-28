import { v } from "convex/values";
import { internal } from "./_generated/api";
import { internalAction } from "./_generated/server";

/** Fail the release if a provisioning row refers to an unavailable implementation. */
export const run = internalAction({
  args: { sourceCommitSha: v.string(), environment: v.string() },
  returns: v.object({
    checkedProvisioningRows: v.number(),
    invalidProvisioningRows: v.number(),
  }),
  handler: (ctx, deploy) => ctx.runAction(internal.provisioningAudit.afterDeploy, deploy),
});
