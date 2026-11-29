import { Effect, Result, Schema, SchemaIssue, pipe } from "effect";
import { internal } from "../_generated/api";
import {
  CONVEX_MANAGEMENT_API_URL,
  createDeployKey,
  createProject,
  ensureProductionDeployment,
  findProject,
  type ConvexCloudDeployment,
  type ManagementApi,
} from "./convexManagementApi";
import type { ProvisionResult, ResourceImplementation } from "./resourceKinds";

/**
 * The `convex-deployment` implementation `jive-resource-convex-deployment-cloud`: a Convex cloud production
 * deployment in Jive's own Convex team, one per organization and name, in a project whose slug is the name. Built into
 * this server for now, under the package name it will have once it is its own resource component, so an
 * organization's configuration doesn't change when it moves.
 *
 * `ready` carries `outputs: { url, deployKey }`: the deployment's URL and a deploy key minted for this call that can
 * push code and run functions, expiring after an hour, so the deploy job that asked pushes with it. A key is minted
 * on every call; none is stored here.
 *
 * Jive's team comes from the deployment's own variables, which this server's deploy sets from its pipeline:
 * `CONVEX_TEAM_ACCESS_TOKEN` (from the secret of that name) and `CONVEX_TEAM_ID`. `CONVEX_MANAGEMENT_API_URL` points
 * the calls elsewhere, for tests.
 */

/** A Convex project slug: lowercase letters, digits and inner hyphens, which `jive provision convex-deployment <name>` names. */
const DeploymentInstance = Schema.Struct({
  name: Schema.String.check(Schema.isPattern(/^[a-z0-9](?:[a-z0-9-]{1,62}[a-z0-9])$/)),
});
const formatIssue = SchemaIssue.makeFormatterDefault();

/** Where new deployments are created; an existing one stays where it is. */
const REGION = "aws-us-east-1";

const refused = (reason: string): ProvisionResult => ({ status: "refused", reason });

export const convexDeploymentCloud: ResourceImplementation = {
  packageName: "jive-resource-convex-deployment-cloud",
  async ensureInstance(ctx, { instance, pipeline }): Promise<ProvisionResult> {
    const decoded = await Effect.runPromise(Effect.result(pipe(Schema.decodeUnknownEffect(DeploymentInstance)(instance), Effect.mapError((e) => formatIssue(e.issue)))));
    if (Result.isFailure(decoded)) {
      return refused(`a convex-deployment instance is { name }, a Convex project slug of 3 to 64 lowercase letters, digits and inner hyphens: ${decoded.failure}`);
    }
    const { name } = decoded.success;
    const token = process.env.CONVEX_TEAM_ACCESS_TOKEN;
    const team = Number(process.env.CONVEX_TEAM_ID);
    if (token === undefined || token === "" || !Number.isInteger(team) || team <= 0) {
      return refused("this Jive server has no Convex team to create deployments in: its deployment lacks CONVEX_TEAM_ACCESS_TOKEN or CONVEX_TEAM_ID");
    }
    const api: ManagementApi = { url: process.env.CONVEX_MANAGEMENT_API_URL ?? CONVEX_MANAGEMENT_API_URL, token };

    const claimed = await ctx.runMutation(internal.convexDeployments.claim, {
      organizationId: pipeline.organizationId, codeRepositoryId: pipeline.codeRepositoryId, name,
    });
    if (claimed.status !== "claimed") return claimed;

    let deployment: ConvexCloudDeployment | null = null;
    try {
      let projectId = claimed.projectId;
      if (projectId === null) {
        const existing = await findProject(api, { team, slug: name });
        if (existing !== undefined && !claimed.projectCreationStarted) {
          return refused(`Jive's Convex team already has a project "${name}" that Jive did not create; choose another name`);
        }
        if (existing === undefined) await ctx.runMutation(internal.convexDeployments.startProjectCreation, { recordId: claimed.recordId });
        const project = existing ?? await createProject(api, { team, slug: name });
        await ctx.runMutation(internal.convexDeployments.recordProject, { recordId: claimed.recordId, projectId: project.id });
        projectId = project.id;
      }
      deployment = await ensureProductionDeployment(api, { project: { id: projectId, slug: name }, region: REGION });
      const now = Date.now();
      const deployKey = await createDeployKey(api, { deployment, name: `jive-${pipeline.repository.owner}-${pipeline.repository.name}-${now}`, now });
      return { status: "ready", instanceId: claimed.recordId, instance: { name }, outputs: { url: deployment.deploymentUrl, deployKey } };
    } catch (error) {
      // Convex hides a thrown error's message from the caller in production; the deploy log needs it. None carries a token or key.
      return refused(`Convex could not provision "${name}": ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      await ctx.runMutation(internal.convexDeployments.release, { recordId: claimed.recordId, deploymentName: deployment === null ? null : deployment.name });
    }
  },
};
