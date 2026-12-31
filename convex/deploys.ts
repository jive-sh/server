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
 * Backfills linked devices and registers the organizations and repositories in `REGISTRATIONS`.
 * Each registration can supply an npm connection and bind an existing Convex server to a repository.
 * Repeating the registration never allocates a replacement server or changes an existing owner.
 */
export const afterDeploy = internalAction({
  args: { sourceCommitSha: v.string(), environment: v.string() },
  returns: v.object({
    repositories: v.number(),
    npmConnections: v.number(),
    convexServers: v.number(),
    ownersRecorded: v.number(),
    devices: v.object({ sessions: v.number(), machines: v.number(), approvalDevices: v.number() }),
    phoneCheckIns: phoneCheckInsSummary,
    memberships: v.object({ organizations: v.number(), withoutOwner: v.number(), registeredWithOwner: v.number() }),
  }),
  handler: async (ctx) => {
    await ctx.runMutation(internal.organizations.initializeMemberships, {});
    const devices = await ctx.runMutation(internal.linkedDevices.backfill, {});
    const phoneCheckIns = await ctx.runAction(internal.linkedDevices.phoneCheckIns, {});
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
    const memberships = await ctx.runAction(internal.organizations.membershipCounts, {});
    return { repositories, npmConnections, convexServers, ownersRecorded, devices, phoneCheckIns, memberships };
  },
});
