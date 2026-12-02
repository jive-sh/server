import { internalMutationGeneric, internalQueryGeneric } from "convex/server";
import { v } from "convex/values";
import { internal } from "./_generated/api";
import { internalAction, internalQuery } from "./_generated/server";
import { jiveTeamApi } from "./model/convexServers";
import { kindOfPublicPackage, packageKind } from "./packageIndex";

const legacyTable = "packageIndex";
const production = "https://adventurous-viper-740.convex.cloud";
const batchSize = 32;

export const legacyDataExists = internalQueryGeneric({
  args: {},
  returns: v.boolean(),
  handler: async ({ db }) => await db.query(legacyTable).first() !== null,
});

export const moveLegacyBatch = internalMutationGeneric({
  args: {},
  returns: v.number(),
  handler: async ({ db }) => {
    const rows = await db.query(legacyTable).take(batchSize);
    for (const { _id, name, firstSeenAt } of rows) {
      const kind = kindOfPublicPackage(name);
      if (kind !== undefined) {
        const current = await db.query("publicPackageNames")
          .withIndex("by_name", (q) => q.eq("name", name)).unique();
        if (current === null) await db.insert("publicPackageNames", { name, kind, firstSeenAt });
        else if (firstSeenAt < current.firstSeenAt) await db.patch("publicPackageNames", current._id, { firstSeenAt });
      }
      await db.delete(legacyTable, _id);
    }
    return rows.length;
  },
});

const indexedName = v.object({ name: v.string(), kind: packageKind, firstSeenAt: v.number() });

export const indexedNames = internalQuery({
  args: {},
  returns: v.array(indexedName),
  handler: async (ctx) => (await ctx.db.query("publicPackageNames").withIndex("by_name").collect())
    .map(({ name, kind, firstSeenAt }) => ({ name, kind, firstSeenAt })),
});

async function removeLegacyTable(): Promise<void> {
  const { token, url } = jiveTeamApi();
  const management = url + "/deployments/adventurous-viper-740/";
  const keyName = "retire-previous-package-index-" + crypto.randomUUID();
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
      body: JSON.stringify({ tableNames: [legacyTable], componentId: null }),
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
  returns: v.object({ names: v.array(indexedName), scheduledCount: v.number(), migration: v.string() }),
  handler: async (ctx, { environment }): Promise<{
    names: Array<typeof indexedName.type>;
    scheduledCount: number;
    migration: string;
  }> => {
    const origin = process.env.CONVEX_CLOUD_URL;
    if (environment !== "latest" || (origin !== production && origin !== "https://api.jive.sh")) {
      return { names: [], scheduledCount: 0, migration: "skipped outside Jive production" };
    }
    let migration = "no rows in the previous index";
    let scheduledCount = 0;
    if (await ctx.runQuery(internal.packageIndexMigration.legacyDataExists, {})) {
      // Observe the cron's initial write before moving names from the previous index.
      await new Promise((resolve) => setTimeout(resolve, 8_000));
      scheduledCount = (await ctx.runQuery(internal.packageIndexMigration.indexedNames, {})).length;
      while (await ctx.runMutation(internal.packageIndexMigration.moveLegacyBatch, {}) > 0) {
        // The two indexes are in different tables to enforce the new three-kind schema during the deploy.
      }
      try {
        await removeLegacyTable();
        migration = "moved matching names with their first-seen times and removed the previous index table";
      } catch (error) {
        const reason = error instanceof Error ? error.message : "Convex table deletion failed";
        migration = "moved matching names and emptied the previous index; physical table removal failed: " + reason;
      }
    }
    const names = await ctx.runQuery(internal.packageIndexMigration.indexedNames, {});
    if (names.length === 0) throw new Error("The package index is empty after the scheduled rollout.");
    return { names, scheduledCount, migration };
  },
});
