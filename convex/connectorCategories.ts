import { v } from "convex/values";
import { internal } from "./_generated/api";
import { internalAction, internalMutation } from "./_generated/server";
import { abstractConnector, collectConnectorCategories } from "./model/connectorCatalog";

export const save = internalMutation({
  args: { collectedAt: v.number(), categories: v.array(abstractConnector) },
  returns: v.null(),
  handler: async (ctx, { collectedAt, categories }) => {
    const current = await ctx.db.query("connectorCategories").unique();
    if (current === null) await ctx.db.insert("connectorCategories", { collectedAt, categories });
    else if (collectedAt >= current.collectedAt) await ctx.db.patch(current._id, { collectedAt, categories });
    return null;
  },
});

const result = v.union(
  v.object({ status: v.literal("collected"), kinds: v.array(v.string()) }),
  v.object({ status: v.literal("failed"), reason: v.string() }),
);
type Collection = { status: "collected"; kinds: string[] } | { status: "failed"; reason: string };

export const refresh = internalAction({
  args: {},
  returns: result,
  handler: async (ctx): Promise<Collection> => {
    const collectedAt = Date.now();
    try {
      const categories = await collectConnectorCategories();
      await ctx.runMutation(internal.connectorCategories.save, { collectedAt, categories });
      return { status: "collected", kinds: categories.map(({ kind }) => kind) };
    } catch (error) {
      const reason = (error instanceof Error ? error.message : "Unknown connector catalog error").slice(0, 500);
      console.error(reason);
      return { status: "failed", reason };
    }
  },
});

export const refreshOnDeploy = internalAction({
  args: { sourceCommitSha: v.string(), environment: v.string() },
  returns: result,
  handler: (ctx): Promise<Collection> => ctx.runAction(internal.connectorCategories.refresh, {}),
});
