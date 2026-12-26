import { v } from "convex/values";
import { Effect, Result } from "effect";
import { query, type QueryCtx } from "./_generated/server";
import { authorizeSharedPipelineCiJob, authorizeSharedPipelineDeployJob } from "./model/connectorPermissions";
import { readWorkflowConnections } from "./model/organizationConnectors";
import { authorizePipelineCaller, authorizePipelineCiIdentity } from "./model/pipelineCaller";

/**
 * The organization `name`, when the job runs in one of its repositories: the one its code repository is registered
 * to, or, in `ciUrl` mode with no registered repository, the one bound to the repository's GitHub owner, which is how
 * pipeline sign-in registers a repository (`model/pipelineSessions.ts`). A repository's job is answered nothing for
 * any other organization.
 *
 * `ciUrl` admits narrow shared-pipeline CI jobs (including same-repo pull requests and non-main branches) for
 * read-only URL lookup only. `deployConnections` stays restricted to `main` deploy jobs with an environment and an
 * explicitly registered repository row.
 */
async function organizationForJob(ctx: QueryCtx, input: { readonly name: string; readonly mode: "ciUrl" | "deployConnections" }) {
  const identity = await ctx.auth.getUserIdentity();
  if (identity === null) return null;
  const authorized = await Effect.runPromise(Effect.result(Effect.gen(function* () {
    if (input.mode === "deployConnections") {
      const caller = yield* authorizePipelineCaller(identity);
      yield* authorizeSharedPipelineDeployJob(caller.job);
      return caller;
    }
    const caller = yield* authorizePipelineCiIdentity(identity);
    yield* authorizeSharedPipelineCiJob(caller.job);
    return caller;
  })));
  if (Result.isFailure(authorized)) return null;
  const caller = authorized.success;
  const repository = await ctx.db.query("codeRepositories").withIndex("by_github_ids", (q) =>
    q.eq("repositoryId", caller.repositoryId).eq("repositoryOwnerId", caller.repositoryOwnerId),
  ).unique();
  const organization = repository !== null
    ? await ctx.db.get(repository.organizationId)
    : input.mode === "ciUrl"
      ? await ctx.db.query("organizations").withIndex("by_github_owner_id", (q) => q.eq("githubOwner.id", caller.repositoryOwnerId)).unique()
      : null;
  return organization !== null && organization.name === input.name ? organization : null;
}

/**
 * Convex verifies the bearer JWT; this read admits narrow shared-pipeline CI jobs (context, build, audit, deploy,
 * and same-repo pull_request) without a deployment environment or session.
 */
export const authenticatedUrl = query({
  args: { name: v.string() },
  returns: v.union(v.null(), v.string()),
  handler: async (ctx, { name }) => (await organizationForJob(ctx, { name, mode: "ciUrl" }))?.convexServer?.url ?? null,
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
    const organization = await organizationForJob(ctx, { name, mode: "deployConnections" });
    if (!organization?.convexServer) return null;
    return {
      url: organization.convexServer.url,
      connections: await readWorkflowConnections(ctx, organization._id),
    };
  },
});
