import { components, internal } from "../_generated/api";
import { CONVEX_DEPLOYMENT_IMPLEMENTATION } from "./convexServers";
import type { ProvisionResult, ResourceImplementation } from "./resourceKinds";

/**
 * The `convex-deployment` implementation `jive-resource-convex-deployment-organization`: the organization's own Convex
 * server (`convexServers.ts`), created with the organization. The instance is `{ name }`, the organization's name, so a
 * repository deploys only to the server of the organization it belongs to.
 *
 * `ready` carries the outputs its deploy job pushes with, as strings: `{ hosting: "managed", url, deployKey }` or
 * `{ hosting: "selfHosted", url, adminKey }`.
 */
export const convexDeploymentOrganization: ResourceImplementation = {
  packageName: CONVEX_DEPLOYMENT_IMPLEMENTATION,
  async ensureInstance(ctx, { instance, pipeline, organizationName }): Promise<ProvisionResult> {
    const name = typeof instance === "object" && instance !== null && "name" in instance ? instance.name : undefined;
    if (name !== organizationName) {
      return { status: "refused", reason: `a convex-deployment instance is { name } naming the repository's organization, ${organizationName}; got ${JSON.stringify(instance)}` };
    }
    const organization = await ctx.runQuery(internal.organizations.convexServerOf, { organizationId: pipeline.organizationId });
    const stored = await ctx.runAction(components.accountKeys.convexServer.credential, { organizationId: pipeline.organizationId });
    if (organization === null || organization.convexServer === undefined || stored === null) {
      return { status: "refused", reason: `the organization ${organizationName} has no Convex server yet` };
    }
    const server = organization.convexServer;
    const outputs: Readonly<Record<string, string>> = server.hosting === "managed"
      ? { hosting: server.hosting, url: server.url, deployKey: stored.credential }
      : { hosting: server.hosting, url: server.url, adminKey: stored.credential };
    return { status: "ready", instanceId: pipeline.organizationId, instance: { name: organizationName }, outputs };
  },
};
