import { v } from "convex/values";
import { mutation } from "./_generated/server";
import { signOutDevice } from "./model/linkedDevices";
import { resolveSession } from "./model/sessions";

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
