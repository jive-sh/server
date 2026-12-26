import { ConvexError, v } from "convex/values";
import { mutation, query } from "./_generated/server";
import { signOutDevice } from "./model/linkedDevices";
import { NOT_SIGNED_IN, extendLiveSession } from "./model/sessions";
import { usernameOf } from "./model/usernames";
import { deviceKind } from "./schema";
import { nameOf, resolveSession } from "./model/beforeOption";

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
 * Records whether the native app holding this session has Jive enabled as an OS passkey provider on its device,
 * extending the live session's expiry. Patches only the caller's own session row.
 */
export const reportPasskeyProvider = mutation({
  args: { sessionToken: v.string(), enabled: v.boolean() },
  returns: v.object({ passkeyProviderEnabled: v.boolean(), passkeyProviderUpdatedAt: v.number() }),
  handler: async (ctx, { sessionToken, enabled }) => {
    const session = await resolveSession(ctx.db, sessionToken);
    if (session === null || await ctx.db.get(session.accountId) === null) throw new ConvexError(NOT_SIGNED_IN);
    const now = Date.now();
    await ctx.db.patch(session._id, {
      passkeyProviderEnabled: enabled,
      passkeyProviderUpdatedAt: now,
    });
    await extendLiveSession(ctx.db, session);
    return { passkeyProviderEnabled: enabled, passkeyProviderUpdatedAt: now };
  },
});

const passkeyProviderSession = v.object({
  sessionId: v.string(),
  deviceId: v.optional(v.string()),
  /** The device's nickname or OS name; absent when neither is known. */
  name: v.optional(v.string()),
  osName: v.optional(v.string()),
  kind: v.optional(deviceKind),
  thisSession: v.boolean(),
  thisDevice: v.boolean(),
  passkeyProviderEnabled: v.literal(true),
  passkeyProviderUpdatedAt: v.optional(v.number()),
});

/**
 * Live sessions of the caller's account that currently report Jive enabled as an OS passkey provider,
 * caller's own device first and then newest report first. A query, so asking does not extend the session.
 */
export const passkeyProviders = query({
  args: { sessionToken: v.string() },
  returns: v.array(passkeyProviderSession),
  handler: async (ctx, { sessionToken }) => {
    const session = await resolveSession(ctx.db, sessionToken);
    if (session === null || await ctx.db.get(session.accountId) === null) throw new ConvexError(NOT_SIGNED_IN);
    const now = Date.now();
    const unexpired = await ctx.db
      .query("sessions")
      .withIndex("by_account_and_expiry", (q) => q.eq("accountId", session.accountId).gt("expiresAt", now))
      .collect();
    const ready = unexpired.filter((entry) => entry.revokedAt === undefined && entry.passkeyProviderEnabled === true);
    const entries = await Promise.all(ready.map(async (entry) => {
      const rawDevice = entry.deviceId === undefined ? null : await ctx.db.get(entry.deviceId);
      const device = rawDevice !== null && rawDevice.accountId === session.accountId ? rawDevice : null;
      const name = device === null ? undefined : nameOf(device);
      return {
        sessionId: entry._id as string,
        ...(device === null ? {} : { deviceId: device._id as string, kind: device.kind }),
        ...(name === undefined ? {} : { name }),
        ...(device?.osName === undefined ? {} : { osName: device.osName }),
        thisSession: entry._id === session._id,
        thisDevice: device !== null && device._id === session.deviceId,
        passkeyProviderEnabled: true as const,
        ...(entry.passkeyProviderUpdatedAt === undefined ? {} : { passkeyProviderUpdatedAt: entry.passkeyProviderUpdatedAt }),
      };
    }));
    return entries.sort((a, b) =>
      Number(b.thisDevice) - Number(a.thisDevice)
      || (b.passkeyProviderUpdatedAt ?? 0) - (a.passkeyProviderUpdatedAt ?? 0)
      || a.sessionId.localeCompare(b.sessionId),
    );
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
