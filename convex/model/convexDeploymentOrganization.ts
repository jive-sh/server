import { Effect, Result } from "effect";
import { components, internal } from "../_generated/api";
import { authorizeSharedPipelineDeployJob } from "./connectorPermissions";
import { CONVEX_DEPLOYMENT_IMPLEMENTATION, mintableDeployment, mintDeployKey } from "./convexServers";
import type { ProvisionResult, ResourceImplementation } from "./resourceKinds";

const refused = (reason: string): ProvisionResult => ({ status: "refused", reason });

/**
 * The `convex-deployment` implementation `jive-resource-convex-deployment-organization`: the organization's own Convex
 * server (`convexServers.ts`), created with the organization. The instance is `{ name }`, the organization's name, so a
 * repository deploys only to the server of the organization it belongs to.
 *
 * Everything is decided before anything is written or minted, in this order:
 * 1. the job is a deploy job of Jive's shared pipeline on the default branch (`connectorPermissions.ts`), since what it
 *    gets deploys to production;
 * 2. the row may be deployed to, and by this repository (`organizations:deployTarget`);
 * 3. for a managed server, the deployment is the organization's own, in Jive's team, and not this server's;
 * 4. then the server is bound to the repository, deciding 2 again in the same mutation;
 * 5. then the key is minted.
 *
 * `ready` carries the outputs its deploy job pushes with, as strings: `{ hosting: "managed", url, deployKey }`, the key
 * minted for this call and expiring after an hour, or `{ hosting: "selfHosted", url, adminKey }`.
 */
export const convexDeploymentOrganization: ResourceImplementation = {
  packageName: CONVEX_DEPLOYMENT_IMPLEMENTATION,
  async ensureInstance(ctx, { instance, pipeline, organizationName }): Promise<ProvisionResult> {
    const allowed = await Effect.runPromise(Effect.result(authorizeSharedPipelineDeployJob(pipeline.job)));
    if (Result.isFailure(allowed)) return refused(`Jive refuses the Convex server's deploy key: ${allowed.failure.reason}`);
    const name = typeof instance === "object" && instance !== null && "name" in instance ? instance.name : undefined;
    if (name !== organizationName) {
      return refused(`a convex-deployment instance is { name } naming the repository's organization, ${organizationName}; got ${JSON.stringify(instance)}`);
    }
    const target = { organizationId: pipeline.organizationId, codeRepositoryId: pipeline.codeRepositoryId };
    const decided = await ctx.runQuery(internal.organizations.deployTarget, target);
    if (decided.status === "refused") return refused(decided.reason);
    const server = decided.convexServer;
    const ready = (outputs: Readonly<Record<string, string>>): ProvisionResult => ({ status: "ready", instanceId: pipeline.organizationId, instance: { name: organizationName }, outputs });
    const bind = async () => await ctx.runMutation(internal.organizations.bindConvexServer, target);
    if (server.hosting === "selfHosted") {
      const stored = await ctx.runAction(components.accountKeys.convexServer.credential, { organizationId: pipeline.organizationId });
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
      step = "mint its deploy key";
      const deployKey = await mintDeployKey({
        deployment: mintable.deployment, keyName: `jive-${pipeline.repository.owner}-${pipeline.repository.name}-${Date.now()}`,
      });
      return ready({ hosting: server.hosting, url: server.url, deployKey });
    } catch {
      // Printed in a public deploy log, so never with Convex's reply.
      return refused(`Jive could not give ${organizationName} a deploy key: it failed to ${step}`);
    }
  },
};
