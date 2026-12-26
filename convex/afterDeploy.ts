import { v } from "convex/values";
import { components, internal } from "./_generated/api";
import { internalAction } from "./_generated/server";

/**
 * The deploy's after-deploy step (`backend-convex.afterDeploy` in package.json): gives every account key's public key
 * line the comment `jive.sh` (`accountKeys/ssh.ts` `setKeyComments`), then audits the provisioning rows
 * (`provisioningAudit.ts`), which fails the release on a stray one.
 */
export const run = internalAction({
  args: { sourceCommitSha: v.string(), environment: v.string() },
  returns: v.object({
    sshKeyCommentsRewritten: v.number(),
    checkedProvisioningRows: v.number(),
    invalidProvisioningRows: v.number(),
  }),
  handler: async (ctx, deploy) => {
    const sshKeyCommentsRewritten = await ctx.runMutation(components.accountKeys.ssh.setKeyComments, {});
    const audit = await ctx.runAction(internal.provisioningAudit.afterDeploy, deploy);
    return { sshKeyCommentsRewritten, ...audit };
  },
});
