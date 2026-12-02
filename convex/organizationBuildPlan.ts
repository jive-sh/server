import { v } from "convex/values";
import { Effect, Result } from "effect";
import { query, type QueryCtx } from "./_generated/server";
import { authorizeSharedPipelineDeployJob } from "./model/connectorPermissions";
import { readWorkflowConnections } from "./model/organizationConnectors";
import { authorizePipelineCaller, authorizePipelineIdentity } from "./model/pipelineCaller";

async function organizationForJob(ctx: QueryCtx, name: string, requiresEnvironment: boolean) {
  const identity = await ctx.auth.getUserIdentity();
  if (identity === null) return null;
  const authorized = await Effect.runPromise(Effect.result(Effect.gen(function* () {
    const caller = requiresEnvironment ? yield* authorizePipelineCaller(identity) : yield* authorizePipelineIdentity(identity);
    yield* authorizeSharedPipelineDeployJob(caller.job);
    return caller;
  })));
  if (Result.isFailure(authorized)) return null;
  const caller = authorized.success;
  const repository = await ctx.db.query("codeRepositories").withIndex("by_github_ids", (q) =>
    q.eq("repositoryId", caller.repositoryId).eq("repositoryOwnerId", caller.repositoryOwnerId),
  ).unique();
  if (repository === null) return null;
  const organization = await ctx.db.get(repository.organizationId);
  return organization?.name === name ? organization : null;
}

/** Convex verifies the bearer JWT; this read requires no deployment environment or session. */
export const authenticatedUrl = query({
  args: { name: v.string() },
  returns: v.union(v.null(), v.string()),
  handler: async (ctx, { name }) => (await organizationForJob(ctx, name, false))?.convexServer?.url ?? null,
});

/** The deployment and its workflow connection catalog, read together for the same registered organization. */
export const authenticatedConnections = query({
  args: { name: v.string() },
  returns: v.union(v.null(), v.object({
    url: v.string(),
    connections: v.array(v.object({
      connection: v.string(),
      system: v.string(),
      types: v.array(v.object({ provider: v.string(), type: v.string() })),
    })),
  })),
  handler: async (ctx, { name }) => {
    const organization = await organizationForJob(ctx, name, true);
    if (!organization?.convexServer) return null;
    return {
      url: organization.convexServer.url,
      connections: await readWorkflowConnections(ctx, organization._id),
    };
  },
});
