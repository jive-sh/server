import { Option, Schema } from "effect";
import { version } from "convex";
import { v, type Infer } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { internalAction, internalMutation, internalQuery, type ActionCtx } from "./_generated/server";
import { managedServerOf, mintableDeployment, mintDeployKey, type ManagedConvexServer } from "./model/convexServers";
import { bootstrapCompute, invokeOrganizationBootstrap } from "./model/invokeOrganizationBootstrap";
import { organizationBootstrapOutcome } from "./model/organizationBootstrap";

type Outcome = Infer<typeof organizationBootstrapOutcome>;
const organization = { organizationId: v.id("organizations") };

/** The organization's template bootstrap; none for one that was made without. */
const bootstrapOf = (row: Doc<"organizations">) => Option.fromUndefinedOr(row.templateBootstrap);

/** The organization's managed server while no repository deploys to it. */
const unboundServerOf = (row: Doc<"organizations">): Option.Option<ManagedConvexServer> =>
  Option.filter(managedServerOf(Option.fromUndefinedOr(row.convexServer)), (server) => Option.isNone(Option.fromUndefinedOr(server.codeRepositoryId)));

export const claim = internalMutation({
  args: organization,
  returns: v.union(v.null(), v.object({ name: v.string(), url: v.string(), team: v.number(), creatorAccountId: v.optional(v.id("accounts")) })),
  handler: async (ctx, { organizationId }) => {
    const maybeRow = Option.fromNullOr(await ctx.db.get(organizationId));
    const maybeQueued = Option.flatMap(Option.flatMap(maybeRow, bootstrapOf), (bootstrap) =>
      bootstrap.status === "queued" ? Option.some(bootstrap) : Option.none(),
    );
    if (Option.isNone(maybeRow) || Option.isNone(maybeQueued)) return;
    const maybeServer = Option.filter(unboundServerOf(maybeRow.value), ({ url }) => url === maybeQueued.value.url);
    if (Option.isNone(maybeServer)) {
      await ctx.db.patch(organizationId, { templateBootstrap: { status: "refused", reason: "targetChanged" } });
      return;
    }
    const { url, team } = maybeServer.value;
    await ctx.db.patch(organizationId, { templateBootstrap: { status: "claimed", url, claimedAt: Date.now() } });
    return {
      name: maybeRow.value.name,
      url,
      team,
      ...(maybeRow.value.createdByAccountId !== undefined ? { creatorAccountId: maybeRow.value.createdByAccountId } : {}),
    };
  },
});

const isClaimed = (row: Doc<"organizations">): boolean => Option.exists(bootstrapOf(row), ({ status }) => status === "claimed");

export const targetMatches = internalQuery({
  args: { ...organization, url: v.string(), team: v.number() },
  returns: v.boolean(),
  handler: async (ctx, { organizationId, url, team }) =>
    Option.exists(
      Option.fromNullOr(await ctx.db.get(organizationId)),
      (row) => isClaimed(row) && Option.exists(unboundServerOf(row), (server) => server.url === url && server.team === team),
    ),
});

export const record = internalMutation({
  args: { ...organization, outcome: organizationBootstrapOutcome },
  returns: v.null(),
  handler: async (ctx, { organizationId, outcome }) => {
    if (Option.exists(Option.fromNullOr(await ctx.db.get(organizationId)), isClaimed)) await ctx.db.patch(organizationId, { templateBootstrap: outcome });
  },
});

const ConfigurationHashes = Schema.Struct({ moduleHashes: Schema.Array(Schema.Unknown) });

/** A preflight only. The worker must enforce an empty target at the deployment commit. */
async function targetIsEmpty(url: string, deployKey: string): Promise<boolean> {
  const origin = new URL(url);
  if (origin.protocol !== "https:" || origin.href !== `${origin.origin}/`) throw new Error("Invalid managed deployment URL.");
  const response = await fetch(new URL("/api/get_config_hashes", origin), {
    method: "POST",
    redirect: "error",
    headers: { authorization: `Convex ${deployKey}`, "content-type": "application/json", "convex-client": `npm-cli-${version}` },
    body: JSON.stringify({ version, adminKey: deployKey }),
  });
  if (!response.ok) throw new Error("Could not verify the deployment's current modules.");
  const configuration = Schema.decodeUnknownSync(ConfigurationHashes)(await response.json());
  return configuration.moduleHashes.length === 0;
}

interface Target {
  readonly organizationId: Id<"organizations">;
  readonly name: string;
  readonly url: string;
  readonly team: number;
  readonly creatorAccountId?: Id<"accounts">;
}

/** A deploy key for the claimed server, once it is verified and empty, or the outcome that ends the bootstrap. */
async function deployKeyFor(
  target: Target,
): Promise<{ readonly status: "minted"; readonly deployKey: string } | { readonly status: "ended"; readonly outcome: Outcome }> {
  const refused = (reason: "targetChanged" | "targetNotEmpty" | "targetVerificationFailed") => ({
    status: "ended" as const,
    outcome: { status: "refused" as const, reason },
  });
  try {
    const verified = await mintableDeployment({ organizationName: target.name, server: { hosting: "managed", team: target.team, url: target.url } });
    if (verified.status !== "mintable") return refused("targetChanged");
    const deployKey = await mintDeployKey({
      deployment: verified.deployment,
      keyName: `organization-bootstrap-${target.organizationId}`,
      mayManageEnvironment: true,
    });
    return (await targetIsEmpty(target.url, deployKey)) ? { status: "minted", deployKey } : refused("targetNotEmpty");
  } catch {
    return refused("targetVerificationFailed");
  }
}

async function bootstrap(ctx: ActionCtx, target: Target): Promise<Outcome> {
  const maybeCompute = bootstrapCompute();
  if (Option.isNone(maybeCompute)) return { status: "blocked", reason: "computeConfiguration" };
  const minted = await deployKeyFor(target);
  if (minted.status === "ended") return minted.outcome;
  const { organizationId, name, url, team, creatorAccountId } = target;
  if (!(await ctx.runQuery(internal.organizationBootstraps.targetMatches, { organizationId, url, team })))
    return { status: "refused", reason: "targetChanged" };
  try {
    const { syncSecret } = await ctx.runAction(internal.sessionSync.configureOrganization, { organizationId, deferInitialSync: true });
    const result = await invokeOrganizationBootstrap(ctx, {
      organizationId,
      organizationName: name,
      deploymentUrl: url,
      deployKey: minted.deployKey,
      sessionSyncSecret: syncSecret,
      ...(creatorAccountId !== undefined ? { creatorAccountId } : {}),
      compute: maybeCompute.value,
    });
    return result.status === "ready" ? { status: "submitted", workerId: result.resource.id } : { status: "refused", reason: "workerRefused" };
  } catch {
    return { status: "unknown", reason: "workerResponseUnknown" };
  }
}

export const run = internalAction({
  args: organization,
  returns: v.null(),
  handler: async (ctx, { organizationId }) => {
    // Convex commits the claim before any external write. An interrupted or ambiguous attempt never reopens it.
    const maybeClaimed = Option.fromNullOr(await ctx.runMutation(internal.organizationBootstraps.claim, { organizationId }));
    if (Option.isNone(maybeClaimed)) return;
    const outcome = await bootstrap(ctx, { organizationId, ...maybeClaimed.value });
    await ctx.runMutation(internal.organizationBootstraps.record, { organizationId, outcome });
  },
});
