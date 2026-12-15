import { Effect, Result } from "effect";
import { components, internal } from "../_generated/api";
import { authorizeSharedPipelineDeployJob } from "./connectorPermissions";
import { ProvisionActor } from "./provisionCaller";
import { CONVEX_DEPLOYMENT_IMPLEMENTATION, mintableDeployment, mintDeployKey, type ConvexServer } from "./convexServers";
import type { ProvisionResult, ResourceImplementation } from "./resourceKinds";

const refused = (reason: string): ProvisionResult => ({ status: "refused", reason });

/**
 * The `convex-deployment` implementation `jive-connector-backend-host-convex`: the organization's own Convex
 * server (`convexServers.ts`), created with the organization. The instance is `{ name }`, the organization's name, so a
 * repository deploys only to the server of the organization it belongs to.
 *
 * Everything is decided before anything is written or minted, in this order:
 * 1. a deploy job is one of Jive's shared pipeline on the default branch (`connectorPermissions.ts`), since what it
 *    gets deploys to production; a person owns the organization, which `provision` decided before this runs;
 * 2. the row may be deployed to, and by this repository, and for a person, its owner is still their account
 *    (`organizations:deployTarget`);
 * 3. for a managed server, the deployment is the organization's own, in Jive's team, and not this server's;
 * 4. then the server is bound to the repository, deciding 2 again in the same mutation;
 * 5. then the key is minted.
 * Only a deploy job for an already-bound repository whose immutable owner matches the organization or the explicit
 * repository registration gets environment access and the issuer's organizationId in outputs. Recheck the binding
 * after Convex mints the key, before returning either value.
 *
 * `ready` carries the outputs its deploy job pushes with, as strings: `{ hosting: "managed", url, deployKey }`, the key
 * minted for this call and expiring after an hour, or `{ hosting: "selfHosted", url, adminKey }`, for a deploy job only:
 * the admin key doesn't expire and the organization's owner supplied it, so a person is handed none.
 */
export const convexDeploymentOrganization: ResourceImplementation = {
  packageName: CONVEX_DEPLOYMENT_IMPLEMENTATION,
  async ensureInstance(ctx, { instance, caller, organizationName }): Promise<ProvisionResult> {
    const allowed = await Effect.runPromise(Effect.result(ProvisionActor.$match(caller.actor, {
      Pipeline: ({ job }) => authorizeSharedPipelineDeployJob(job),
      Person: () => Effect.void,
    })));
    if (Result.isFailure(allowed)) return refused(`Jive refuses the Convex server's deploy key: ${allowed.failure.reason}`);
    const name = typeof instance === "object" && instance !== null && "name" in instance ? instance.name : undefined;
    if (name !== organizationName) {
      return refused(`a convex-deployment instance is { name } naming the repository's organization, ${organizationName}; got ${JSON.stringify(instance)}`);
    }
    const target = {
      organizationId: caller.organizationId,
      codeRepositoryId: caller.codeRepositoryId,
      ...ProvisionActor.$match(caller.actor, { Pipeline: () => ({}), Person: ({ accountId }) => ({ askedByAccountId: accountId }) }),
    };
    const decided = await ctx.runQuery(internal.organizations.deployTarget, target);
    if (decided.status === "refused") return refused(decided.reason);
    const server = decided.convexServer;
    const ready = (outputs: Readonly<Record<string, string>>): ProvisionResult => ({ status: "ready", instanceId: caller.organizationId, instance: { name: organizationName }, outputs });
    const bind = async () => await ctx.runMutation(internal.organizations.bindConvexServer, target);
    if (server.hosting === "selfHosted") {
      if (ProvisionActor.$is("Person")(caller.actor)) {
        return refused(`the Convex server of ${organizationName} is self-hosted: its owner supplied its admin key, so Jive hands it only to a deploy job`);
      }
      const stored = await ctx.runAction(components.accountKeys.convexServer.credential, { organizationId: caller.organizationId });
      if (stored === null) return refused(`the organization ${organizationName} has no Convex server yet`);
      const bound = await bind();
      return bound.status === "refused" ? refused(bound.reason) : ready({ hosting: server.hosting, url: server.url, adminKey: stored.credential });
    }
    let step = "look up its deployment";
    try {
      const mintable = await mintableDeployment({ organizationName, server });
      if (mintable.status === "refused") return refused(mintable.reason);
      step = "bind it to this repository";
      const bound = await bind();
      if (bound.status === "refused") return refused(bound.reason);
      const sameDeployment = (candidate: ConvexServer) => candidate.hosting === "managed" &&
        candidate.team === server.team && candidate.url === mintable.deployment.deploymentUrl &&
        candidate.codeRepositoryId === caller.codeRepositoryId;
      if (!sameDeployment(bound.convexServer)) return refused("The organization's deployment changed during provisioning.");
      const mayManageEnvironment = ProvisionActor.$is("Pipeline")(caller.actor) &&
        decided.mayManageEnvironment && bound.mayManageEnvironment;
      step = "mint its deploy key";
      const deployKey = await mintDeployKey({
        deployment: mintable.deployment, mayManageEnvironment, keyName: `jive-${caller.repository.owner}-${caller.repository.name}-${ProvisionActor.$match(caller.actor, { Pipeline: () => "", Person: () => "person-" })}${Date.now()}`,
      });
      const outputs = { hosting: server.hosting, url: server.url, deployKey };
      if (!mayManageEnvironment) return ready(outputs);
      step = "confirm the deployment binding";
      const current = await ctx.runQuery(internal.organizations.deployTarget, target);
      if (current.status !== "allowed" || !current.mayManageEnvironment || !sameDeployment(current.convexServer)) {
        return refused("The organization's deployment authorization changed during provisioning.");
      }
      return ready({ ...outputs, organizationId: caller.organizationId });
    } catch {
      // A deploy job prints it in a public log, so never with Convex's reply.
      return refused(`Jive could not give ${organizationName} a deploy key: it failed to ${step}`);
    }
  },
};
