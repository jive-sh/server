import { v } from "convex/values";
import { components } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { internalMutation } from "./_generated/server";
import { platformAdmins } from "./model/platformRole";

/**
 * Gives the `admin` platform role (`model/platformRole.ts`) to the account that, before 0.61.0, was the only one allowed
 * to create organizations. That account was picked by its sign-up name; the records that rule wrote name it by id:
 * every organization's `createdByAccountId` and `ownerAccountId`, and every `organizationCreations` reservation, were
 * written only for it. So the role goes to the one account those records name, and to none when they name none or
 * several. Does nothing once any account is an admin, so it runs on every deploy (`afterDeploy.ts`).
 */
export const grantAdminToRecordedCreator = internalMutation({
  args: {},
  returns: v.union(
    v.object({ status: v.literal("alreadyGranted") }),
    v.object({ status: v.literal("granted") }),
    v.object({ status: v.literal("notGranted"), recordedAccounts: v.number() }),
  ),
  handler: async (ctx) => {
    if ((await platformAdmins(ctx.db)).length > 0) return { status: "alreadyGranted" as const };
    const recorded = new Set<Id<"accounts">>();
    for (const organization of await ctx.db.query("organizations").collect()) {
      if (organization.createdByAccountId !== undefined) recorded.add(organization.createdByAccountId);
      if (organization.ownerAccountId !== undefined) recorded.add(organization.ownerAccountId);
    }
    for (const reservation of await ctx.db.query("organizationCreations").collect()) recorded.add(reservation.accountId);
    const [only] = recorded;
    if (recorded.size !== 1 || only === undefined || await ctx.db.get(only) === null) return { status: "notGranted" as const, recordedAccounts: recorded.size };
    await ctx.db.patch(only, { platformRole: "admin" });
    return { status: "granted" as const };
  },
});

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
