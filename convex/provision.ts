import { v } from "convex/values";
import { Option } from "effect";
import { internal } from "./_generated/api";
import { action, internalMutation, internalQuery, type ActionCtx } from "./_generated/server";
import { ownedRepositoryNamed } from "./model/organizationOwner";
import { ENVIRONMENT_NAME, ProvisionActor, personProvisionCaller, pipelineProvisionCaller, type ProvisionCaller } from "./model/provisionCaller";
import { RESOURCE_KINDS, resourceKindNamed, type ProvisionResult } from "./model/resourceKinds";
import { resolveAndExtendSession } from "./model/sessions";

/**
 * `provision`: "make sure this resource instance exists" (Alex, 2026-11-01: "the api is provision"). The default
 * export, so callers name it `provision` over the HTTP API and `api.provision.default` from the typed client. The
 * caller names the kind and the instance; the organization's one configured implementation of that kind does the
 * work. Contract: `docs/jive_server_provision_api.md` in jive-sh/jive.
 */

export const provisionResult = v.union(
  v.object({ status: v.literal("ready"), instanceId: v.string(), instance: v.any(), outputs: v.optional(v.record(v.string(), v.string())) }),
  v.object({ status: v.literal("inProgress"), retryAfterSeconds: v.number() }),
  v.object({ status: v.literal("personNeeded"), reason: v.string(), url: v.string() }),
  v.object({ status: v.literal("passkeyApproval"), reason: v.string(), url: v.string(), rpId: v.string(), passkeyId: v.optional(v.string()) }),
  v.object({ status: v.literal("refused"), reason: v.string() }),
);

/**
 * The pipeline a person provisions for: the code repository it deploys from, and the GitHub Actions environment, which a
 * kind that needs none may leave out. A deploy job names none: its own claims say which pipeline it is.
 */
export const namedPipeline = v.object({
  repository: v.object({ owner: v.string(), name: v.string() }),
  environment: v.optional(v.string()),
});

export default action({
  args: { sessionToken: v.string(), kind: v.string(), instance: v.any(), pipeline: v.optional(namedPipeline) },
  returns: provisionResult,
  handler: (ctx, args) => provisionInstance(ctx, args),
});

const refused = (reason: string): ProvisionResult => ({ status: "refused", reason });

/** The asker, or why it may not ask. */
type ResolvedCaller =
  | { readonly status: "allowed"; readonly caller: ProvisionCaller }
  | { readonly status: "refused"; readonly reason: string };

interface NamedPipeline {
  readonly repository: { readonly owner: string; readonly name: string };
  readonly environment?: string | undefined;
}

/**
 * Resolves who asks from the session token alone: a deploy job's pipeline session, or the session of the person who owns
 * the organization the named repository is registered to. A pipeline's token opens no person's session and the other way
 * round, and which one it is decides every later check.
 */
async function resolveCaller(ctx: ActionCtx, input: { readonly sessionToken: string; readonly pipeline?: NamedPipeline | undefined }): Promise<ResolvedCaller> {
  const pipeline = await ctx.runQuery(internal.pipelineSessions.pipeline, { sessionToken: input.sessionToken });
  if (pipeline !== null) {
    if (input.pipeline !== undefined) return { status: "refused", reason: "a deploy job provisions for its own pipeline and names none" };
    return { status: "allowed", caller: pipelineProvisionCaller(pipeline) };
  }
  const person = await ctx.runMutation(internal.provision.personCaller, {
    sessionToken: input.sessionToken,
    ...(input.pipeline === undefined ? {} : { pipeline: input.pipeline }),
  });
  if (person.status === "refused") return person;
  return { status: "allowed", caller: personProvisionCaller({ ...person, maybeEnvironment: Option.fromUndefinedOr(person.environment) }) };
}

/**
 * Resolves who asks, then the organization's implementation of `kind`, and calls its component's standard call.
 */
export async function provisionInstance(ctx: ActionCtx, input: {
  readonly sessionToken: string;
  readonly kind: string;
  readonly instance: unknown;
  readonly pipeline?: NamedPipeline | undefined;
}): Promise<ProvisionResult> {
  const resolved = await resolveCaller(ctx, input);
  if (resolved.status === "refused") return refused(resolved.reason);
  const { caller } = resolved;
  const resourceKind = resourceKindNamed(input.kind);
  if (resourceKind === undefined) {
    return refused(`"${input.kind}" is not a resource kind Jive knows; it knows ${RESOURCE_KINDS.map(({ kind }) => kind).join(", ")}`);
  }
  const { actor } = caller;
  if (ProvisionActor.$is("Pipeline")(actor) && resourceKind.requiresProtectedRef && !actor.job.refProtected) {
    return refused(`the job runs on ${actor.job.ref}, an unprotected branch or tag; protect it on GitHub to let it provision`);
  }
  const configured = await ctx.runQuery(internal.provision.configuredImplementation, { organizationId: caller.organizationId, kind: input.kind });
  if (configured.implementation === null) {
    return refused(`the organization ${configured.organizationName} has no implementation configured for ${input.kind}`);
  }
  const implementation = resourceKind.implementations.find(({ packageName }) => packageName === configured.implementation);
  if (implementation === undefined) {
    return refused(`the organization ${configured.organizationName} configured ${configured.implementation} for ${input.kind}, which this server has not installed`);
  }
  const result = await implementation.ensureInstance(ctx, { instance: input.instance, caller, organizationName: configured.organizationName });
  // External providers can yield while the session or membership is revoked. Never return their credentials then.
  if (input.kind === "convex-deployment" && result.status === "ready" && ProvisionActor.$is("Pipeline")(caller.actor)) {
    const current = await ctx.runQuery(internal.pipelineSessions.pipeline, { sessionToken: input.sessionToken });
    if (!current || current.organizationId !== caller.organizationId || current.codeRepositoryId !== caller.codeRepositoryId) {
      return refused("The deployment's pipeline session is no longer current.");
    }
  }
  if (ProvisionActor.$is("Person")(caller.actor)) {
    const current = await ctx.runMutation(internal.provision.personCaller, {
      sessionToken: input.sessionToken,
      ...(input.pipeline === undefined ? {} : { pipeline: input.pipeline }),
    });
    if (current.status === "refused") return refused(current.reason);
    if (current.organizationId !== caller.organizationId || current.codeRepositoryId !== caller.codeRepositoryId) {
      return refused("The organization is unavailable to this account.");
    }
  }
  const asker = ProvisionActor.$match(caller.actor, { Pipeline: () => "its deploy job", Person: () => "the organization's owner" });
  const environment = Option.getOrElse(caller.maybeEnvironment, () => "no environment");
  console.log(`provision ${input.kind} ${JSON.stringify(input.instance)} for ${caller.repository.owner}/${caller.repository.name} (${environment}), asked by ${asker}: ${result.status}`);
  return result;
}

/**
 * The person a live session belongs to, asking for a pipeline they name: allowed only for a code repository registered
 * to an organization their account owns (`model/organizationOwner.ts`). A use of the session, so it extends it.
 */
export const personCaller = internalMutation({
  args: { sessionToken: v.string(), pipeline: v.optional(namedPipeline) },
  returns: v.union(
    v.object({
      status: v.literal("allowed"),
      accountId: v.id("accounts"),
      organizationId: v.id("organizations"),
      codeRepositoryId: v.id("codeRepositories"),
      repository: v.object({ owner: v.string(), name: v.string() }),
      environment: v.optional(v.string()),
    }),
    v.object({ status: v.literal("refused"), reason: v.string() }),
  ),
  handler: async (ctx, { sessionToken, pipeline }) => {
    const denied = (reason: string) => ({ status: "refused" as const, reason });
    const session = await resolveAndExtendSession(ctx.db, sessionToken);
    if (session === null) return denied("the session token opens no live session; sign in with `jive login`, or a deploy job with `jive login --cicd`");
    if (pipeline === undefined) return denied("a person names the pipeline they provision for: its repository, and its GitHub Actions environment when the kind needs one");
    const { owner, name } = pipeline.repository;
    if (pipeline.environment !== undefined && !ENVIRONMENT_NAME.test(pipeline.environment)) {
      return denied("a GitHub Actions environment is named with 1 to 255 letters, digits, dots, underscores and hyphens");
    }
    const found = await ownedRepositoryNamed(ctx.db, { accountId: session.accountId, owner, name });
    switch (found.status) {
      // One answer, so it doesn't say whether another account's organization has that repository.
      case "ownsNone":
      case "notOwned":
        return denied(`${owner}/${name} is not a code repository registered to an organization this account owns`);
      case "ambiguous":
        return denied(`several registered code repositories are named ${owner}/${name}, so Jive picks none`);
      case "found":
        return {
          status: "allowed" as const,
          accountId: session.accountId,
          organizationId: found.organization._id,
          codeRepositoryId: found.repository._id,
          repository: { owner: found.repository.owner, name: found.repository.name },
          ...(pipeline.environment === undefined ? {} : { environment: pipeline.environment }),
        };
    }
  },
});

/** The organization's name and its configured implementation of `kind`, or null for none. */
export const configuredImplementation = internalQuery({
  args: { organizationId: v.id("organizations"), kind: v.string() },
  returns: v.object({ organizationName: v.string(), implementation: v.union(v.null(), v.string()) }),
  handler: async (ctx, { organizationId, kind }) => {
    const organization = await ctx.db.get(organizationId);
    const configured = await ctx.db
      .query("resourceImplementations")
      .withIndex("by_organization_and_kind", (q) => q.eq("organizationId", organizationId).eq("kind", kind))
      .unique();
    return {
      organizationName: organization !== null ? organization.name : organizationId,
      implementation: configured !== null ? configured.implementation : null,
    };
  },
});
