import { ConvexError, v } from "convex/values";
import { query } from "./_generated/server";
import { NOT_SIGNED_IN, resolveSession } from "./model/sessions";

/**
 * The organizations registered on Jive, for a signed-in account's home page. Jive records no organization membership
 * yet (README, "Not built yet"), so no organization names its members or anyone's role, and every signed-in account
 * sees the same list: each organization's name and the code repositories registered to it. Today every organization
 * comes from `model/registrations.ts`, which is public in this repository, or from a deployment admin's `seed:*` run.
 */
export const list = query({
  args: { sessionToken: v.string() },
  returns: v.array(v.object({
    name: v.string(),
    codeRepositories: v.array(v.object({ owner: v.string(), name: v.string() })),
  })),
  handler: async (ctx, { sessionToken }) => {
    if (await resolveSession(ctx.db, sessionToken) === null) throw new ConvexError(NOT_SIGNED_IN);
    const organizations = await ctx.db.query("organizations").withIndex("by_name").collect();
    return await Promise.all(organizations.map(async (organization) => {
      const repositories = await ctx.db.query("codeRepositories").withIndex("by_organization", (q) => q.eq("organizationId", organization._id)).collect();
      return {
        name: organization.name,
        codeRepositories: repositories.map(({ owner, name }) => ({ owner, name })),
      };
    }));
  },
});
