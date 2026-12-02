import { ConvexError, v } from "convex/values";
import { query } from "./_generated/server";
import { NOT_SIGNED_IN, resolveSession } from "./model/sessions";

export const list = query({
  args: { sessionToken: v.string() },
  returns: v.array(v.object({ name: v.string(), npmUrl: v.string() })),
  handler: async (ctx, { sessionToken }) => {
    const session = await resolveSession(ctx.db, sessionToken);
    if (session === null || await ctx.db.get(session.accountId) === null) throw new ConvexError(NOT_SIGNED_IN);
    const workflows = await ctx.db.query("packageIndex")
      .withIndex("by_kind_and_name", (q) => q.eq("kind", "workflow")).collect();
    return workflows.map(({ name }) => ({ name, npmUrl: "https://www.npmjs.com/package/" + encodeURIComponent(name) }));
  },
});
