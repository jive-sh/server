import { queryGeneric } from "convex/server";

/** Who the caller's token says they are, as the organization's functions would read it; null with no accepted token. */
export const whoami = queryGeneric({
  args: {},
  handler: async (ctx) => await ctx.auth.getUserIdentity(),
});
