import { Option, Schema } from "effect";
import { version } from "convex";
import { v, type Infer } from "convex/values";
import { internal } from "./_generated/api";
import { internalAction, internalMutation, internalQuery } from "./_generated/server";
import { mintableDeployment, mintDeployKey } from "./model/convexServers";
import { bootstrapComputeOf, invokeOrganizationBootstrap } from "./model/invokeOrganizationBootstrap";
import { organizationBootstrapOutcome } from "./model/organizationBootstrap";

type Outcome = Infer<typeof organizationBootstrapOutcome>;
const organization = { organizationId: v.id("organizations") };

export const claim = internalMutation({
  args: organization,
  returns: v.union(v.null(), v.object({ name: v.string(), url: v.string(), team: v.number() })),
  handler: async (ctx, { organizationId }) => {
    const row = await ctx.db.get(organizationId);
    if (row?.templateBootstrap?.status !== "queued") return null;
    const server = row.convexServer;
    if (server?.hosting !== "managed" || server.url !== row.templateBootstrap.url || server.codeRepositoryId !== undefined) {
      await ctx.db.patch(organizationId, { templateBootstrap: { status: "refused", reason: "targetChanged" } });
      return null;
    }
    await ctx.db.patch(organizationId, { templateBootstrap: { status: "claimed", url: server.url, claimedAt: Date.now() } });
    return { name: row.name, url: server.url, team: server.team };
  },
});

export const targetMatches = internalQuery({
  args: { ...organization, url: v.string(), team: v.number() },
  returns: v.boolean(),
  handler: async (ctx, { organizationId, url, team }) => {
    const row = await ctx.db.get(organizationId);
    const server = row?.convexServer;
    return row?.templateBootstrap?.status === "claimed" && server?.hosting === "managed" &&
      server.url === url && server.team === team && server.codeRepositoryId === undefined;
  },
});

export const record = internalMutation({
  args: { ...organization, outcome: organizationBootstrapOutcome },
  returns: v.null(),
  handler: async (ctx, { organizationId, outcome }) => {
    if ((await ctx.db.get(organizationId))?.templateBootstrap?.status === "claimed") {
      await ctx.db.patch(organizationId, { templateBootstrap: outcome });
    }
    return null;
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

export const run = internalAction({
  args: organization,
  returns: v.null(),
  handler: async (ctx, { organizationId }) => {
    // Convex commits the claim before any external write. An interrupted or ambiguous attempt never reopens it.
    const target = await ctx.runMutation(internal.organizationBootstraps.claim, { organizationId });
    if (target === null) return null;
    const finish = (outcome: Outcome) => ctx.runMutation(internal.organizationBootstraps.record, { organizationId, outcome });
    const maybeCompute = bootstrapComputeOf(process.env.ORGANIZATION_BOOTSTRAP_COMPUTE);
    if (Option.isNone(maybeCompute)) return await finish({ status: "blocked", reason: "computeConfiguration" });

    let deployKey;
    try {
      const verified = await mintableDeployment({
        organizationName: target.name,
        server: { hosting: "managed", team: target.team, url: target.url },
      });
      if (verified.status !== "mintable") return await finish({ status: "refused", reason: "targetChanged" });
      deployKey = await mintDeployKey({
        deployment: verified.deployment,
        keyName: `organization-bootstrap-${organizationId}`,
        mayManageEnvironment: true,
      });
      if (!await targetIsEmpty(target.url, deployKey)) return await finish({ status: "refused", reason: "targetNotEmpty" });
    } catch {
      return await finish({ status: "refused", reason: "targetVerificationFailed" });
    }

    if (!await ctx.runQuery(internal.organizationBootstraps.targetMatches, { organizationId, url: target.url, team: target.team })) {
      return await finish({ status: "refused", reason: "targetChanged" });
    }

    let result;
    try {
      result = await invokeOrganizationBootstrap(ctx, {
        organizationId, organizationName: target.name, deploymentUrl: target.url, deployKey, compute: maybeCompute.value,
      });
    } catch {
      return await finish({ status: "unknown", reason: "workerResponseUnknown" });
    }
    return await finish(result.status === "ready"
      ? { status: "submitted", workerId: result.resource.id }
      : { status: "refused", reason: "workerRefused" });
  },
});
