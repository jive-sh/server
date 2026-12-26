import { v } from "convex/values";
import { Effect, Option, Result } from "effect";
import type { Doc } from "./_generated/dataModel";
import { query, type QueryCtx } from "./_generated/server";
import { authorizeSharedPipelineCiJob, authorizeSharedPipelineDeployJob } from "./model/connectorPermissions";
import { documentOf } from "./model/documents";
import { readWorkflowConnections } from "./model/organizationConnectors";
import { authorizePipelineCaller, authorizePipelineCiIdentity } from "./model/pipelineCaller";
import { organizationOfGithubOwner, repositoryWithIds } from "./model/pipelineSessions";

/**
 * The organization `name`, when the job runs in one of its repositories: the one its code repository is registered
 * to, or, in `ciUrl` mode with no registered repository, the one bound to the repository's GitHub owner, which is how
 * pipeline sign-in registers a repository (`model/pipelineSessions.ts`). A repository's job is answered nothing for
 * any other organization, and neither is a job Jive refuses: both are none.
 *
 * `ciUrl` admits narrow shared-pipeline CI jobs (including same-repo pull requests and non-main branches) for
 * read-only URL lookup only. `deployConnections` stays restricted to `main` deploy jobs with an environment and an
 * explicitly registered repository row.
 */
async function organizationForJob(
  ctx: QueryCtx,
  input: { readonly name: string; readonly mode: "ciUrl" | "deployConnections" },
): Promise<Option.Option<Doc<"organizations">>> {
  const maybeIdentity = Option.fromNullOr(await ctx.auth.getUserIdentity());
  if (Option.isNone(maybeIdentity)) return Option.none();
  const authorized = await Effect.runPromise(
    Effect.result(
      Effect.gen(function* () {
        if (input.mode === "deployConnections") {
          const caller = yield* authorizePipelineCaller(maybeIdentity.value);
          yield* authorizeSharedPipelineDeployJob(caller.job);
          return caller;
        }
        const caller = yield* authorizePipelineCiIdentity(maybeIdentity.value);
        yield* authorizeSharedPipelineCiJob(caller.job);
        return caller;
      }),
    ),
  );
  if (Result.isFailure(authorized)) return Option.none();
  const caller = authorized.success;
  const maybeRepository = await repositoryWithIds(ctx.db, caller);
  const maybeOrganization = Option.isSome(maybeRepository)
    ? await documentOf(ctx.db, Option.some(maybeRepository.value.organizationId))
    : input.mode === "ciUrl"
      ? await organizationOfGithubOwner(ctx.db, caller.repositoryOwnerId)
      : Option.none();
  return Option.filter(maybeOrganization, ({ name }) => name === input.name);
}

/**
 * Convex verifies the bearer JWT; this read admits narrow shared-pipeline CI jobs (context, build, audit, deploy,
 * and same-repo pull_request) without a deployment environment or session.
 */
export const authenticatedUrl = query({
  args: { name: v.string() },
  returns: v.union(v.null(), v.string()),
  handler: async (ctx, { name }) => {
    const maybeOrganization = await organizationForJob(ctx, { name, mode: "ciUrl" });
    return Option.match(
      Option.flatMapNullishOr(maybeOrganization, (organization) => organization.convexServer),
      { onNone: () => {}, onSome: ({ url }) => url },
    );
  },
});

/** The deployment and its workflow connection catalog, read together for the same registered organization. */
export const authenticatedConnections = query({
  args: { name: v.string() },
  returns: v.union(
    v.null(),
    v.object({
      url: v.string(),
      connections: v.array(
        v.object({
          connection: v.string(),
          system: v.string(),
          types: v.array(v.object({ provider: v.string(), type: v.string() })),
        }),
      ),
    }),
  ),
  handler: async (ctx, { name }) => {
    const maybeOrganization = await organizationForJob(ctx, { name, mode: "deployConnections" });
    const maybeServer = Option.flatMapNullishOr(maybeOrganization, (organization) => organization.convexServer);
    if (Option.isNone(maybeOrganization) || Option.isNone(maybeServer)) return;
    return { url: maybeServer.value.url, connections: await readWorkflowConnections(ctx, maybeOrganization.value._id) };
  },
});
