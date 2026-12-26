import { v, type Infer } from "convex/values";
import { Option, Schema, Struct } from "effect";
import { internal } from "./_generated/api";
import { action, internalMutation, internalQuery, type ActionCtx } from "./_generated/server";
import { optionalField } from "./model/optionalField";
import { ownedRepositoryNamed } from "./model/organizationOwner";
import { ENVIRONMENT_NAME, ProvisionActor, personProvisionCaller, pipelineProvisionCaller, type ProvisionCaller } from "./model/provisionCaller";
import { RESOURCE_KINDS, installedImplementation, provisionResult, provisionableKind, type ProvisionResult } from "./model/resourceKinds";
import { extendedSession } from "./model/sessions";

/**
 * `provision`: "make sure this resource instance exists" (Alex, 2026-11-01: "the api is provision"). The default
 * export, so callers name it `provision` over the HTTP API and `api.provision.default` from the typed client. The
 * caller names the kind and the instance; the organization's one configured implementation of that kind does the
 * work. Contract: `docs/jive_server_provision_api.md` in jive-sh/jive.
 */

/**
 * The pipeline a person provisions for: the code repository it deploys from, and the GitHub Actions environment, which a
 * kind that needs none may leave out. A deploy job names none: its own claims say which pipeline it is.
 */
export const namedPipeline = v.object({
  repository: v.object({ owner: v.string(), name: v.string() }),
  environment: v.optional(v.string()),
});
type NamedPipeline = Infer<typeof namedPipeline>;

export default action({
  args: { sessionToken: v.string(), kind: v.string(), instance: v.any(), pipeline: v.optional(namedPipeline) },
  returns: provisionResult,
  handler: (ctx, { sessionToken, kind, instance, ...named }) =>
    provisionInstance(ctx, { sessionToken, kind, instance, maybePipeline: Option.fromUndefinedOr(named.pipeline) }),
});

const refused = (reason: string) => ({ status: "refused" as const, reason });

const personAnswer = v.union(
  v.object({
    status: v.literal("allowed"),
    accountId: v.id("accounts"),
    organizationId: v.id("organizations"),
    codeRepositoryId: v.id("codeRepositories"),
    repository: v.object({ owner: v.string(), name: v.string() }),
    environment: v.optional(v.string()),
  }),
  v.object({ status: v.literal("refused"), reason: v.string() }),
);

/** The asker, or why it may not ask. */
type ResolvedCaller = { readonly status: "allowed"; readonly caller: ProvisionCaller } | { readonly status: "refused"; readonly reason: string };

interface Asked {
  readonly sessionToken: string;
  readonly maybePipeline: Option.Option<NamedPipeline>;
}

const askPerson = (ctx: ActionCtx, { sessionToken, maybePipeline }: Asked): Promise<Infer<typeof personAnswer>> =>
  ctx.runMutation(internal.provision.personCaller, { sessionToken, ...optionalField("pipeline", maybePipeline) });

/**
 * Resolves who asks from the session token alone: a deploy job's pipeline session, or the session of the person who owns
 * the organization the named repository is registered to. A pipeline's token opens no person's session and the other way
 * round, and which one it is decides every later check.
 */
async function resolveCaller(ctx: ActionCtx, asked: Asked): Promise<ResolvedCaller> {
  const maybeJob = Option.fromNullOr(await ctx.runQuery(internal.pipelineSessions.pipeline, { sessionToken: asked.sessionToken }));
  if (Option.isSome(maybeJob)) {
    if (Option.isSome(asked.maybePipeline)) return refused("a deploy job provisions for its own pipeline and names none");
    return { status: "allowed", caller: pipelineProvisionCaller(maybeJob.value) };
  }
  const person = await askPerson(ctx, asked);
  if (person.status === "refused") return person;
  return { status: "allowed", caller: personProvisionCaller({ ...person, maybeEnvironment: Option.fromUndefinedOr(person.environment) }) };
}

/** Whether the person who asked may still act for the organization, and for the repository, that was resolved for them. */
async function personStillMay(ctx: ActionCtx, asked: Asked, caller: ProvisionCaller): Promise<Option.Option<string>> {
  const current = await askPerson(ctx, asked);
  if (current.status === "refused") return Option.some(current.reason);
  const isSame = current.organizationId === caller.organizationId && current.codeRepositoryId === caller.codeRepositoryId;
  return isSame ? Option.none() : Option.some("The organization is unavailable to this account.");
}

/**
 * Resolves who asks, then the organization's implementation of `kind`, and calls its component's standard call.
 */
export async function provisionInstance(ctx: ActionCtx, input: Asked & { readonly kind: string; readonly instance: unknown }): Promise<ProvisionResult> {
  const { kind, instance } = input;
  const resolved = await resolveCaller(ctx, input);
  if (resolved.status === "refused") return resolved;
  const { caller } = resolved;
  const maybeKind = provisionableKind(kind);
  if (Option.isNone(maybeKind)) return refused(`"${kind}" is not a resource kind Jive knows; it knows ${RESOURCE_KINDS.map((known) => known.kind).join(", ")}`);
  const resourceKind = maybeKind.value;
  const { actor } = caller;
  if (ProvisionActor.$is("Pipeline")(actor) && resourceKind.requiresProtectedRef && !actor.job.refProtected) {
    return refused(`the job runs on ${actor.job.ref}, an unprotected branch or tag; protect it on GitHub to let it provision`);
  }
  const configured = await ctx.runQuery(internal.provision.configuredImplementation, { organizationId: caller.organizationId, kind });
  const { organizationName } = configured;
  const maybeConfigured = Option.fromNullOr(configured.implementation);
  if (Option.isNone(maybeConfigured)) return refused(`the organization ${organizationName} has no implementation configured for ${kind}`);
  const maybeImplementation = installedImplementation(resourceKind, maybeConfigured.value);
  if (Option.isNone(maybeImplementation)) {
    return refused(`the organization ${organizationName} configured ${maybeConfigured.value} for ${kind}, which this server has not installed`);
  }
  const result = await maybeImplementation.value.ensureInstance(ctx, { instance, caller, organizationName });
  // External providers can yield while the session or membership is revoked. Never return their credentials then.
  const maybeRevoked = ProvisionActor.$is("Person")(actor) ? await personStillMay(ctx, input, caller) : Option.none();
  if (Option.isSome(maybeRevoked)) return refused(maybeRevoked.value);
  const asker = ProvisionActor.$match(actor, { Pipeline: () => "its deploy job", Person: () => "the organization's owner" });
  const environment = Option.getOrElse(caller.maybeEnvironment, () => "no environment");
  console.log(
    `provision ${kind} ${JSON.stringify(instance)} for ${caller.repository.owner}/${caller.repository.name} (${environment}), asked by ${asker}: ${result.status}`,
  );
  return result;
}

/**
 * The person a live session belongs to, asking for a pipeline they name: allowed only for a code repository registered
 * to an organization their account owns (`model/organizationOwner.ts`). A use of the session, so it extends it.
 */
export const personCaller = internalMutation({
  args: { sessionToken: v.string(), pipeline: v.optional(namedPipeline) },
  returns: personAnswer,
  handler: async (ctx, { sessionToken, ...named }) => {
    const maybeSession = await extendedSession(ctx.db, sessionToken);
    if (Option.isNone(maybeSession))
      return refused("the session token opens no live session; sign in with `jive login`, or a deploy job with `jive login --cicd`");
    const { accountId } = maybeSession.value;
    const maybePipeline = Option.fromUndefinedOr(named.pipeline);
    if (Option.isNone(maybePipeline))
      return refused("a person names the pipeline they provision for: its repository, and its GitHub Actions environment when the kind needs one");
    const pipeline = maybePipeline.value;
    const { owner, name } = pipeline.repository;
    if (Option.exists(Option.fromUndefinedOr(pipeline.environment), (environment) => !ENVIRONMENT_NAME.test(environment))) {
      return refused("a GitHub Actions environment is named with 1 to 255 letters, digits, dots, underscores and hyphens");
    }
    const found = await ownedRepositoryNamed(ctx.db, { accountId, owner, name });
    switch (found.status) {
      // One answer, so it doesn't say whether another account's organization has that repository.
      case "ownsNone":
      case "notOwned":
        return refused(`${owner}/${name} is not a code repository registered to an organization this account owns`);
      case "ambiguous":
        return refused(`several registered code repositories are named ${owner}/${name}, so Jive picks none`);
      case "found":
        return {
          status: "allowed" as const,
          accountId,
          organizationId: found.organization._id,
          codeRepositoryId: found.repository._id,
          repository: { owner: found.repository.owner, name: found.repository.name },
          ...Struct.pick(pipeline, ["environment"]),
        };
    }
  },
});

/** `provisionInstance` reads an organization with none configured as null. */
const encodeConfigured = Schema.encodeSync(Schema.Struct({ organizationName: Schema.String, implementation: Schema.OptionFromNullOr(Schema.String) }));

/** The organization's name and its configured implementation of `kind`, or null for none. */
export const configuredImplementation = internalQuery({
  args: { organizationId: v.id("organizations"), kind: v.string() },
  returns: v.object({ organizationName: v.string(), implementation: v.union(v.null(), v.string()) }),
  handler: async (ctx, { organizationId, kind }) => {
    const maybeOrganization = Option.fromNullOr(await ctx.db.get(organizationId));
    const maybeConfigured = Option.fromNullOr(
      await ctx.db
        .query("resourceImplementations")
        .withIndex("by_organization_and_kind", (q) => q.eq("organizationId", organizationId).eq("kind", kind))
        .unique(),
    );
    return encodeConfigured({
      organizationName: Option.match(maybeOrganization, { onNone: () => organizationId, onSome: ({ name }) => name }),
      implementation: Option.map(maybeConfigured, ({ implementation }) => implementation),
    });
  },
});
