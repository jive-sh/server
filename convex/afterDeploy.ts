import { v } from "convex/values";
import { internal } from "./_generated/api";
import { internalAction } from "./_generated/server";

const platformRoleGrant = v.union(
  v.object({ status: v.literal("alreadyGranted") }),
  v.object({ status: v.literal("granted") }),
  v.object({ status: v.literal("notGranted"), recordedAccounts: v.number() }),
);

/**
 * The deploy's after-deploy step (`backend-convex.afterDeploy` in package.json): gives the platform admin its role and
 * records it on unrecorded signing passkeys (`platformRoles.ts`), then audits the provisioning rows
 * (`provisioningAudit.ts`), which fails the release on a stray one.
 */
export const run = internalAction({
  args: { sourceCommitSha: v.string(), environment: v.string() },
  returns: v.object({
    platformAdmin: platformRoleGrant,
    signingPasskeyCreatorsRecorded: v.number(),
    checkedProvisioningRows: v.number(),
    invalidProvisioningRows: v.number(),
  }),
  handler: async (ctx, deploy) => {
    const platformAdmin = await ctx.runMutation(internal.platformRoles.grantAdminToRecordedCreator, {});
    const signingPasskeyCreatorsRecorded = await ctx.runMutation(internal.platformRoles.recordSigningPasskeyCreators, {});
    const audit = await ctx.runAction(internal.provisioningAudit.afterDeploy, deploy);
    return { platformAdmin, signingPasskeyCreatorsRecorded, ...audit };
  },
});
