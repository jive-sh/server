import { v } from "convex/values";
import { Option } from "effect";
import { components, internal } from "./_generated/api";
import { internalAction } from "./_generated/server";
import { phoneCheckInsSummary } from "./linkedDevices";
import { managedServerOf } from "./model/convexServers";
import { deploymentVariable } from "./model/deploymentVariables";
import { optionalField } from "./model/optionalField";
import { REGISTRATIONS } from "./model/registrations";

/**
 * Run by the deploy after the push (`backend-convex.afterDeploy`), with the commit and the environment the hook
 * passes: gives every account without an SSH key one (`ssh:afterDeploy`) and every session, machine and phone from before linked devices a row (`linkedDevices:backfill`), then registers `REGISTRATIONS`, storing each
 * organization's npm connection from the deployment variable its registration names, and checking each registered
 * organization's existing Convex server without allocating a replacement, and binding
 * it to the repository its registration names, and recording the owner of each one that has none
 * (`organizations:recordRegisteredOwner`). Running it again creates nothing.
 */
export const afterDeploy = internalAction({
  args: { sourceCommitSha: v.string(), environment: v.string() },
  returns: v.object({
    accounts: v.number(),
    created: v.number(),
    repositories: v.number(),
    npmConnections: v.number(),
    convexServers: v.number(),
    ownersRecorded: v.number(),
    devices: v.object({ sessions: v.number(), machines: v.number(), approvalDevices: v.number() }),
    phoneCheckIns: phoneCheckInsSummary,
    memberships: v.object({ organizations: v.number(), withoutOwner: v.number(), registeredWithOwner: v.number() }),
  }),
  handler: async (ctx, args) => {
    await ctx.runMutation(internal.organizations.initializeMemberships, {});
    const keys = await ctx.runAction(internal.ssh.afterDeploy, args);
    const devices = await ctx.runMutation(internal.linkedDevices.backfill, {});
    const phoneCheckIns = await ctx.runQuery(internal.linkedDevices.phoneCheckIns, {});
    let repositories = 0;
    let npmConnections = 0;
    const convexServers = 0;
    let ownersRecorded = 0;
    for (const registration of REGISTRATIONS) {
      const organizationId = await ctx.runMutation(internal.seed.organization, {
        organizationName: registration.organizationName,
        ...optionalField("githubOwner", registration.githubOwner),
      });
      if (await ctx.runMutation(internal.organizations.recordRegisteredOwner, { organizationName: registration.organizationName })) ownersRecorded += 1;
      for (const repository of registration.repositories) {
        await ctx.runMutation(internal.seed.organizationWithRepository, { organizationName: registration.organizationName, repository });
        repositories += 1;
      }
      for (const [kind, implementation] of Object.entries(registration.resourceImplementations)) {
        await ctx.runMutation(internal.seed.resourceImplementation, { organizationName: registration.organizationName, kind, implementation });
      }
      if (Option.isSome(registration.npmConnectionFromDeploymentVariable)) {
        const variable = registration.npmConnectionFromDeploymentVariable.value;
        const maybeToken = deploymentVariable(variable);
        if (Option.isNone(maybeToken)) {
          console.log(`${registration.organizationName}'s npm connection is unchanged: the deployment has no ${variable}`);
        } else {
          await ctx.runAction(components.accountKeys.npmConnection.save, { organizationId, token: maybeToken.value });
          npmConnections += 1;
        }
      }
      if (registration.managedConvexServer) {
        const maybeExisting = Option.fromNullOr(await ctx.runQuery(internal.organizations.convexServerOf, { organizationId }));
        if (Option.isNone(managedServerOf(Option.flatMapNullishOr(maybeExisting, (existing) => existing.convexServer)))) {
          throw new Error(`The registered organization ${registration.organizationName} needs its existing managed deployment recorded before deploying.`);
        }
        await ctx.runMutation(internal.organizations.bindConvexServerToRegistered, {
          organizationId,
          githubRepositoryId: registration.convexServerRepositoryId,
        });
      }
    }
    const memberships = await ctx.runQuery(internal.organizations.membershipCounts, {});
    return { ...keys, repositories, npmConnections, convexServers, ownersRecorded, devices, phoneCheckIns, memberships };
  },
});
