import { v } from "convex/values";
import { components } from "./_generated/api";
import { internalMutation } from "./_generated/server";
import { platformAdmins } from "./model/platformRole";

/**
 * Records the platform admin as the creator of every npm signing passkey that has none (each created before 0.18.1,
 * when the admin's account was the only one doing npm work), so `signingPasskey.ts` decides only from a recorded creator.
 * Records nothing unless exactly one account is an admin. Answers how many passkeys it recorded.
 */
export const recordSigningPasskeyCreators = internalMutation({
  args: {},
  returns: v.number(),
  handler: async (ctx) => {
    const admins = await platformAdmins(ctx.db);
    const [admin] = admins;
    if (admins.length !== 1 || admin === undefined) return 0;
    return await ctx.runMutation(components.accountKeys.npmConnection.recordCreatorOfUnrecordedPasskeys, { accountId: admin._id });
  },
});
