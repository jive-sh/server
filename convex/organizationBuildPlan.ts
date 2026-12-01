import { v } from "convex/values";
import { Effect, Result, pipe } from "effect";
import { query } from "./_generated/server";
import { authorizeSharedPipelineDeployJob } from "./model/connectorPermissions";
import { authorizePipelineIdentity } from "./model/pipelineCaller";

/** Convex verifies the bearer JWT; this read requires no deployment environment or session. */
export const authenticatedUrl = query({
  args: { name: v.string() },
  returns: v.union(v.null(), v.string()),
  handler: async (ctx, { name }) => {
    const identity = await ctx.auth.getUserIdentity();
    if (identity === null) return null;
    const authorized = await Effect.runPromise(Effect.result(pipe(
      authorizePipelineIdentity(identity),
      Effect.tap(({ job }) => authorizeSharedPipelineDeployJob(job)),
    )));
    if (Result.isFailure(authorized)) return null;
    const caller = authorized.success;
    const repository = await ctx.db.query("codeRepositories").withIndex("by_github_ids", (q) =>
      q.eq("repositoryId", caller.repositoryId).eq("repositoryOwnerId", caller.repositoryOwnerId),
    ).unique();
    if (repository === null) return null;
    const organization = await ctx.db.get(repository.organizationId);
    return organization?.name === name ? organization.convexServer?.url ?? null : null;
  },
});
