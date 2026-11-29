import { v } from "convex/values";
import { Option } from "effect";
import { components, internal } from "./_generated/api";
import { internalAction } from "./_generated/server";
import { REGISTRATIONS } from "./model/registrations";

/**
 * Run by the deploy after the push (`backend-convex.afterDeploy`), with the commit and the environment the hook
 * passes: gives every account without an SSH key one (`ssh:afterDeploy`), then registers `REGISTRATIONS`, storing each
 * organization's npm connection from the deployment variable its registration names. Running it again creates nothing.
 */
export const afterDeploy = internalAction({
  args: { sourceCommitSha: v.string(), environment: v.string() },
  returns: v.object({ accounts: v.number(), created: v.number(), repositories: v.number(), npmConnections: v.number() }),
  handler: async (ctx, args) => {
    const keys = await ctx.runAction(internal.ssh.afterDeploy, args);
    let repositories = 0;
    let npmConnections = 0;
    for (const registration of REGISTRATIONS) {
      const organizationId = await ctx.runMutation(internal.seed.organization, {
        organizationName: registration.organizationName,
        ...(Option.isSome(registration.githubOwner) ? { githubOwner: registration.githubOwner.value } : {}),
      });
      for (const repository of registration.repositories) {
        await ctx.runMutation(internal.seed.organizationWithRepository, { organizationName: registration.organizationName, repository });
        repositories += 1;
      }
      for (const [kind, implementation] of Object.entries(registration.resourceImplementations)) {
        await ctx.runMutation(internal.seed.resourceImplementation, { organizationName: registration.organizationName, kind, implementation });
      }
      if (Option.isSome(registration.npmConnectionFromDeploymentVariable)) {
        const variable = registration.npmConnectionFromDeploymentVariable.value;
        const token = process.env[variable];
        if (token === undefined || token.trim() === "") {
          console.log(`${registration.organizationName}'s npm connection is unchanged: the deployment has no ${variable}`);
        } else {
          await ctx.runAction(components.accountKeys.npmConnection.save, { organizationId, token: token.trim() });
          npmConnections += 1;
        }
      }
    }
    return { ...keys, repositories, npmConnections };
  },
});
