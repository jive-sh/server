import { v } from "convex/values";
import { query } from "./_generated/server";

export const active = query({
  args: { organizationId: v.string() },
  handler: async (ctx, { organizationId }) => {
    const key = await ctx.db.query("workerSigningKeys").withIndex("by_organization", (q) => q.eq("organizationId", organizationId)).unique();
    if (key === null) return null;
    const { organization, keyId, keyVersion, sealed, publicKey } = key;
    return { organization, keyId, keyVersion, sealed, publicKey };
  },
});
