import { queryGeneric } from "convex/server";
import { Option } from "effect";

/** Who the caller's token says they are, as the organization's functions would read it: nobody with no accepted token. */
export const whoami = queryGeneric({
  args: {},
  handler: async (ctx) => Option.toArray(Option.fromNullOr(await ctx.auth.getUserIdentity())),
});
