import { v } from "convex/values";
import { internalMutation } from "./_generated/server";

/** Administrative membership changes, internal only: no account can grant itself access. */
export const set = internalMutation({
  args: { organizationId: v.id("organizations"), accountId: v.id("accounts"), role: v.union(v.literal("owner"), v.literal("member"), v.null()) },
  returns: v.null(),
  handler: async (ctx, { organizationId, accountId, role }) => {
    if (await ctx.db.get(organizationId) === null || await ctx.db.get(accountId) === null) throw new Error("Organization or account unavailable.");
    const existing = await ctx.db.query("organizationMemberships").withIndex("by_organization_and_account", (q) => q.eq("organizationId", organizationId).eq("accountId", accountId)).unique();
    if (role === null) {
      if (existing !== null) await ctx.db.delete(existing._id);
    } else if (existing === null) await ctx.db.insert("organizationMemberships", { organizationId, accountId, role });
    else await ctx.db.patch(existing._id, { role });
    await ctx.db.patch(organizationId, { membershipsInitialized: true });
    return null;
  },
});
