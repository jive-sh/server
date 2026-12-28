import { v } from "convex/values";
import { components } from "./_generated/api";
import { internalAction } from "./_generated/server";

/**
 * The deploy's after-deploy step (`backend-convex.afterDeploy` in package.json): gives every account key's public key
 * line the comment `jive.sh` (`accountKeys/ssh.ts` `setKeyComments`).
 */
export const run = internalAction({
  args: { sourceCommitSha: v.string(), environment: v.string() },
  returns: v.object({
    sshKeyCommentsRewritten: v.number(),
  }),
  handler: async (ctx) => {
    const sshKeyCommentsRewritten = await ctx.runMutation(components.accountKeys.ssh.setKeyComments, {});
    return { sshKeyCommentsRewritten };
  },
});
