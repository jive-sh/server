import { internalMutationGeneric, internalQueryGeneric } from "convex/server";
import { v } from "convex/values";
import { internal } from "./_generated/api";
import { internalAction, internalQuery } from "./_generated/server";
import { jiveTeamApi } from "./model/convexServers";
import { packageKind } from "./packageIndex";

const retiredTables = ["workflowCatalog", "workflowCatalogPages", "connectorCategories"] as const;
const production = "https://adventurous-viper-740.convex.cloud";
const batchSize = 32;

export const legacyDataExists = internalQueryGeneric({
  args: {},
  returns: v.boolean(),
  handler: async (ctx) => {
    for (const table of retiredTables) {
      if (await ctx.db.query(table).first() !== null) return true;
    }
    return false;
  },
});

// These tables are intentionally absent from the current schema. This is restricted to the three retired catalogs.
export const clearLegacyBatch = internalMutationGeneric({
  args: {},
  returns: v.number(),
  handler: async (ctx) => {
    let deleted = 0;
    for (const table of retiredTables) {
      for (const row of await ctx.db.query(table).take(batchSize)) {
        await ctx.db.delete(table, row._id);
        deleted++;
      }
    }
    return deleted;
  },
});

const indexedName = v.object({ name: v.string(), kind: packageKind, firstSeenAt: v.number() });

export const indexedNames = internalQuery({
  args: {},
  returns: v.array(indexedName),
  handler: async (ctx) => (await ctx.db.query("packageIndex").withIndex("by_name").collect())
    .map(({ name, kind, firstSeenAt }) => ({ name, kind, firstSeenAt })),
});

async function removeLegacyTables(): Promise<void> {
  const { token, url } = jiveTeamApi();
  const management = url + "/deployments/adventurous-viper-740/";
  const keyName = "retire-package-catalog-" + crypto.randomUUID();
  const managementHeaders = { Authorization: "Bearer " + token, "Content-Type": "application/json" };
  const created = await fetch(management + "create_deploy_key", {
    method: "POST",
    headers: managementHeaders,
    body: JSON.stringify({ name: keyName, expiresAt: Date.now() + 35 * 60_000, allowedActions: ["deployment:data:write"] }),
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  });
  if (!created.ok) throw new Error("Convex migration key creation returned HTTP " + created.status);
  try {
    const issued: { deployKey?: unknown } | null = await created.json().catch(() => null);
    const deployKey = issued?.deployKey;
    if (typeof deployKey !== "string" || !deployKey.startsWith("prod:adventurous-viper-740|")) {
      throw new Error("Convex returned a migration key for an unexpected deployment");
    }
    const response = await fetch(production + "/api/delete_tables", {
      method: "POST",
      headers: { Authorization: "Convex " + deployKey, "Content-Type": "application/json" },
      body: JSON.stringify({ tableNames: retiredTables, componentId: null }),
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw new Error("Convex table deletion returned HTTP " + response.status);
  } finally {
    const revoked = await fetch(management + "delete_deploy_key", {
      method: "POST",
      headers: managementHeaders,
      body: JSON.stringify({ id: keyName }),
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    }).catch(() => undefined);
    if (!revoked?.ok) console.warn("Convex could not revoke the temporary migration key before its expiry.");
  }
}

export const afterDeploy = internalAction({
  args: { sourceCommitSha: v.string(), environment: v.string() },
  returns: v.object({ names: v.array(indexedName), migration: v.string() }),
  handler: async (ctx, { environment }): Promise<{ names: Array<typeof indexedName.type>; migration: string }> => {
    const origin = process.env.CONVEX_CLOUD_URL;
    if (environment !== "latest" || (origin !== production && origin !== "https://api.jive.sh")) {
      return { names: [], migration: "skipped outside Jive production" };
    }
    let migration = "retired catalogs already empty";
    if (await ctx.runQuery(internal.packageIndexMigration.legacyDataExists, {})) {
      try {
        await removeLegacyTables();
        migration = "removed the three retired catalog tables";
      } catch (error) {
        const reason = error instanceof Error ? error.message : "Convex table deletion failed";
        while (await ctx.runMutation(internal.packageIndexMigration.clearLegacyBatch, {}) > 0) {
          // Drain only the retired catalogs using the application's database access.
        }
        migration = "cleared all retired rows; physical table removal failed: " + reason;
      }
    }
    const names = await ctx.runQuery(internal.packageIndexMigration.indexedNames, {});
    if (names.length === 0) throw new Error("The package index is empty after the scheduled rollout.");
    return { names, migration };
  },
});
