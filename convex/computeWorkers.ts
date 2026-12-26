import { makeFunctionReference } from "convex/server";
import { v, type Infer, type ObjectType } from "convex/values";
import { Array as Arr, Option } from "effect";
import { compute } from "jive-resource-provider-compute";
import { grant } from "jive-abstract-connector";
import { components, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { action, internalMutation, internalQuery, type ActionCtx } from "./_generated/server";
import { isOwnerOf, organizationNamed } from "./model/organizationMembership";
import { signedInAccount } from "./model/organizationOwner";
import { livePipelineSession } from "./model/pipelineSessions";
import { NOT_SIGNED_IN } from "./model/sessions";

/**
 * Running DigitalOcean workers and volumes through an organization's compute connection, for an owner's session or a
 * pipeline session of one of the organization's repositories. These calls write no grant: each acts as its caller's
 * holder (`repository:<codeRepositoryId>` for a pipeline, as npm's mount names it, or `account:<accountId>` for an
 * owner), and the component refuses whatever that holder hasn't been granted. A pipeline whose repository joined the
 * organization therefore runs nothing until an owner grants it, through `allow`.
 *
 * The provider's grants, as the component checks them: creating a worker needs `run` on its pool (`decomp`); reading
 * or removing it needs `run` on the worker itself (`decomp/build`) or on every worker (`*`); mounting a volume needs
 * `mount` on that volume; creating or removing a volume needs `administer` on it.
 *
 * This lets an owner or a pipeline start a worker today. p-worker.md tracks the separate decision about which
 * service starts workflow workers.
 */

const refused = (reason: string) => ({ status: "refused", reason }) as const;
const NOT_ALLOWED = "This session may not run compute for this organization.";
const NOT_THE_OWNER = "Only an owner of this organization may grant compute.";

const refusal = v.object({ status: v.literal("refused"), reason: v.string() });
const callerArgs = { sessionToken: v.string(), organizationName: v.string() };
/** What `callerOf` answers. It declares no `returns`, so the generated `internal` types its answer as any, and `resolved` names it with this type instead. */
type CallerAnswer =
  | { readonly status: "allowed"; readonly kind: "pipeline" | "owner"; readonly organization: Id<"organizations">; readonly holder: string }
  | Infer<typeof refusal>;
const askCaller = makeFunctionReference<"query", ObjectType<typeof callerArgs>, CallerAnswer>("computeWorkers:callerOf");

/** Who is calling: the organization's owner, or a pipeline of one of its repositories, as the holder its grants name. */
export const callerOf = internalQuery({
  args: callerArgs,
  handler: async (ctx, { sessionToken, organizationName }): Promise<CallerAnswer> => {
    const maybeOrganization = Option.map(await organizationNamed(ctx.db, organizationName), ({ _id }) => _id);
    const maybePipeline = await livePipelineSession(ctx.db, sessionToken);
    if (Option.isSome(maybePipeline)) {
      const { organizationId, codeRepositoryId } = maybePipeline.value;
      if (!Option.contains(maybeOrganization, organizationId)) return refused(NOT_ALLOWED);
      return { status: "allowed", kind: "pipeline", organization: organizationId, holder: `repository:${codeRepositoryId}` };
    }
    const maybeAccount = await signedInAccount(ctx.db, sessionToken);
    if (Option.isNone(maybeAccount)) return refused(NOT_SIGNED_IN);
    const accountId = maybeAccount.value._id;
    if (Option.isNone(maybeOrganization) || !(await isOwnerOf(ctx.db, maybeOrganization.value, accountId))) return refused(NOT_ALLOWED);
    return { status: "allowed", kind: "owner", organization: maybeOrganization.value, holder: `account:${accountId}` };
  },
});

const identity = v.object({ sessionToken: v.string(), organizationName: v.string(), connection: v.optional(v.string()) });

/** The caller and the connection to act through: the one named, if it is the organization's, or its only one. */
async function resolved(ctx: Pick<ActionCtx, "runQuery">, input: Infer<typeof identity>, ownerOnly = false) {
  const caller = await ctx.runQuery(askCaller, { sessionToken: input.sessionToken, organizationName: input.organizationName });
  if (caller.status !== "allowed") return caller;
  if (ownerOnly && caller.kind !== "owner") return refused(NOT_THE_OWNER);
  const connections = await ctx.runQuery(components.computeDigitalOcean.connection.forOrganization, { organization: caller.organization });
  const maybeNamed = Option.fromUndefinedOr(input.connection);
  const maybeChosen = Option.isSome(maybeNamed)
    ? Arr.findFirst(connections, ({ connection }) => maybeNamed.value === connection || maybeNamed.value === "computeDigitalOcean:" + connection)
    : connections.length === 1
      ? Arr.head(connections)
      : Option.none();
  if (Option.isNone(maybeChosen)) {
    return refused(
      connections.length === 0
        ? "The organization has no DigitalOcean connection."
        : Option.isNone(maybeNamed)
          ? "The organization has several DigitalOcean connections; name one."
          : "That isn't one of the organization's DigitalOcean connections.",
    );
  }
  return { status: "allowed" as const, caller: { holder: caller.holder, organization: caller.organization }, connection: maybeChosen.value.connection };
}

const grantArgs = {
  ...identity.fields,
  holder: v.union(v.object({ repository: v.id("codeRepositories") }), v.object({ account: v.literal("self") })),
  grants: v.array(grant),
};
const grantResult = v.union(v.object({ status: v.literal("allowed"), holder: v.string() }), refusal);

/**
 * The trusted setup: an owner replaces every compute grant of one holder, a repository of the organization's or the
 * owner's own account. Only the grants named here are written, and nothing a worker call sends ever becomes one.
 */
export const allow = action({
  args: grantArgs,
  returns: grantResult,
  handler: (ctx, args) => ctx.runMutation(internal.computeWorkers.replaceGrants, args),
});

/** Keeps the authority checks and grant replacement in one transaction. */
export const replaceGrants = internalMutation({
  args: grantArgs,
  returns: grantResult,
  handler: async (ctx, { holder, grants, ...input }) => {
    const found = await resolved(ctx, input, true);
    if (found.status !== "allowed") return found;
    if (grants.some((wanted) => Option.isSome(Option.fromUndefinedOr(wanted.immutableId))))
      return refused("DigitalOcean compute grants accept resource names only.");
    if ("repository" in holder) {
      const maybeRepository = Option.fromNullOr(await ctx.db.get(holder.repository));
      if (!Option.exists(maybeRepository, ({ organizationId }) => organizationId === found.caller.organization))
        return refused("That repository isn't one of this organization's.");
    }
    const named = "repository" in holder ? `repository:${holder.repository}` : found.caller.holder;
    await ctx.runMutation(components.computeDigitalOcean.connection.allow, {
      connection: found.connection,
      organization: found.caller.organization,
      holder: named,
      grants,
    });
    return { status: "allowed" as const, holder: named };
  },
});

/** Starts a worker from `spec`, the compute provider's worker spec, passed to the connector unchanged. */
export const run = action({
  args: { ...identity.fields, spec: compute.resourceTypes.worker.spec },
  handler: async (ctx, { spec, ...input }) => {
    const found = await resolved(ctx, input);
    if (found.status !== "allowed") return found;
    return await ctx.runAction(components.computeDigitalOcean.workers.create, { connection: found.connection, caller: found.caller, spec });
  },
});

/** A worker: its state, exit code and output, before and after its machine is gone. */
export const get = action({
  args: { ...identity.fields, id: v.string() },
  handler: async (ctx, { id, ...input }) => {
    const found = await resolved(ctx, input);
    if (found.status !== "allowed") return found;
    return await ctx.runAction(components.computeDigitalOcean.workers.get, { connection: found.connection, caller: found.caller, id });
  },
});

/** Removes a worker at once. */
export const remove = action({
  args: { ...identity.fields, id: v.string() },
  handler: async (ctx, { id, ...input }) => {
    const found = await resolved(ctx, input);
    if (found.status !== "allowed") return found;
    return await ctx.runAction(components.computeDigitalOcean.workers.remove, { connection: found.connection, caller: found.caller, id });
  },
});

/** Makes a filesystem (kept under the `createVolume` name for compatibility), a DigitalOcean network file share, which workers granted `mount` on it may mount. */
export const createVolume = action({
  args: { ...identity.fields, spec: compute.resourceTypes.filesystem.spec },
  handler: async (ctx, { spec, ...input }) => {
    const found = await resolved(ctx, input);
    if (found.status !== "allowed") return found;
    return await ctx.runAction(components.computeDigitalOcean.filesystems.create, { connection: found.connection, caller: found.caller, spec });
  },
});

/** Removes a filesystem (kept under the `removeVolume` name for compatibility), and its share with it. */
export const removeVolume = action({
  args: { ...identity.fields, id: v.string() },
  handler: async (ctx, { id, ...input }) => {
    const found = await resolved(ctx, input);
    if (found.status !== "allowed") return found;
    return await ctx.runAction(components.computeDigitalOcean.filesystems.remove, { connection: found.connection, caller: found.caller, id });
  },
});
