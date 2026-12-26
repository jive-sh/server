import { v } from "convex/values";
import { Option, Struct } from "effect";
import { query } from "./_generated/server";

/** The organization's worker signing key, or null while none is stored. */
export const active = query({
  args: { organizationId: v.string() },
  handler: async (ctx, { organizationId }) =>
    Option.match(
      Option.fromNullOr(
        await ctx.db
          .query("workerSigningKeys")
          .withIndex("by_organization", (q) => q.eq("organizationId", organizationId))
          .unique(),
      ),
      {
        onNone: () => {},
        onSome: Struct.pick(["organization", "keyId", "keyVersion", "sealed", "publicKey"]),
      },
    ),
});
