import { v } from "convex/values";
import { mutation } from "./_generated/server";
import { signOutDevice } from "./model/linkedDevices";
import { extendLiveSession, resolveSession } from "./model/sessions";
import { usernameOf } from "./model/usernames";

/** Renew a person's session on foreground use and return the current display name and expiry. */
export const renew = mutation({
  args: { sessionToken: v.string() },
  returns: v.union(v.null(), v.object({ username: v.string(), sessionExpiresAt: v.number() })),
  handler: async (ctx, { sessionToken }) => {
    const session = await resolveSession(ctx.db, sessionToken);
    if (session === null) return null;
    const account = await ctx.db.get(session.accountId);
    if (account === null) return null;
    const renewed = await extendLiveSession(ctx.db, session);
    return { username: usernameOf(account), sessionExpiresAt: renewed.expiresAt };
  },
});

/**
 * Signs out the device of the presented session, as `linkedDevices:signOut` does: every session it holds stops working for
 * every call at once, and it gets no more approval notifications. Signing out twice is not an error.
 */
export const signOut = mutation({
  args: { sessionToken: v.string() },
  returns: v.null(),
  handler: async (ctx, { sessionToken }) => {
    const session = await resolveSession(ctx.db, sessionToken);
    if (session === null) return null;
    await ctx.db.patch(session._id, { revokedAt: Date.now() });
    if (session.deviceId !== undefined && await ctx.db.get(session.deviceId) !== null) await signOutDevice(ctx.db, session.deviceId);
    return null;
  },
});
