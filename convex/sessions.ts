import { v } from "convex/values";
import { Option, Struct } from "effect";
import { mutation, query, type DatabaseReader } from "./_generated/server";
import { documentOf } from "./model/documents";
import { shownNameOf, signOutDevice } from "./model/linkedDevices";
import { optionalField } from "./model/optionalField";
import { deviceOfSession } from "./model/sessionAdmins";
import { accountOf, extendLiveSession, isOnDevice, isRevoked, liveSession, notSignedIn } from "./model/sessions";
import { enqueueAccountSessionRevoke, syncCtxOf } from "./model/sessionSync";
import { usernameOf } from "./model/usernames";
import { deviceKind } from "./schema";

/** Renew a person's session on foreground use and return the current display name and expiry, or null for a signed-out session. */
export const renew = mutation({
  args: { sessionToken: v.string() },
  returns: v.union(v.null(), v.object({ username: v.string(), sessionExpiresAt: v.number() })),
  handler: async (ctx, { sessionToken }) => {
    const maybeSession = await liveSession(ctx.db, sessionToken);
    const maybeAccount = await accountOf(ctx.db, maybeSession);
    if (Option.isNone(maybeSession) || Option.isNone(maybeAccount)) return;
    const renewed = await extendLiveSession(ctx.db, maybeSession.value, {
      maybeScheduler: Option.some(ctx.scheduler),
      maybeSessionToken: Option.some(sessionToken),
    });
    return { username: usernameOf(maybeAccount.value), sessionExpiresAt: renewed.expiresAt };
  },
});

/** The live session a token opens, of an account that still exists. */
async function sessionWithAccount(db: DatabaseReader, sessionToken: string) {
  const maybeSession = await liveSession(db, sessionToken);
  Option.getOrThrowWith(await accountOf(db, maybeSession), notSignedIn);
  return Option.getOrThrowWith(maybeSession, notSignedIn);
}

/**
 * Records whether the native app holding this session has Jive enabled as an OS passkey provider on its device,
 * extending the live session's expiry. Patches only the caller's own session row.
 */
export const reportPasskeyProvider = mutation({
  args: { sessionToken: v.string(), enabled: v.boolean() },
  returns: v.object({ passkeyProviderEnabled: v.boolean(), passkeyProviderUpdatedAt: v.number() }),
  handler: async (ctx, { sessionToken, enabled }) => {
    const session = await sessionWithAccount(ctx.db, sessionToken);
    const report = { passkeyProviderEnabled: enabled, passkeyProviderUpdatedAt: Date.now() };
    await ctx.db.patch(session._id, report);
    await extendLiveSession(ctx.db, session, { maybeScheduler: Option.some(ctx.scheduler), maybeSessionToken: Option.some(sessionToken) });
    return report;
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
    const session = await sessionWithAccount(ctx.db, sessionToken);
    const unexpired = await ctx.db
      .query("sessions")
      .withIndex("by_account_and_expiry", (q) => q.eq("accountId", session.accountId).gt("expiresAt", Date.now()))
      .take(512);
    const ready = unexpired.filter((entry) => !isRevoked(entry) && Option.contains(Option.fromUndefinedOr(entry.passkeyProviderEnabled), true));
    const entries = await Promise.all(
      ready.map(async (entry) => {
        const maybeDevice = await deviceOfSession(ctx.db, entry);
        return {
          // 0 for a report from before the time was kept, so it comes last.
          reportedAt: Option.getOrElse(Option.fromUndefinedOr(entry.passkeyProviderUpdatedAt), () => 0),
          shown: {
            sessionId: entry._id,
            ...Option.match(maybeDevice, {
              onNone: () => ({}),
              onSome: (device) => ({
                deviceId: device._id,
                kind: device.kind,
                ...optionalField("name", shownNameOf(device)),
                ...Struct.pick(device, ["osName"]),
              }),
            }),
            thisSession: entry._id === session._id,
            thisDevice: Option.exists(maybeDevice, ({ _id }) => isOnDevice(session, _id)),
            passkeyProviderEnabled: true as const,
            ...Struct.pick(entry, ["passkeyProviderUpdatedAt"]),
          },
        };
      }),
    );
    return entries
      .sort(
        (a, b) => Number(b.shown.thisDevice) - Number(a.shown.thisDevice) || b.reportedAt - a.reportedAt || a.shown.sessionId.localeCompare(b.shown.sessionId),
      )
      .map(({ shown }) => shown);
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
    const maybeSession = await liveSession(ctx.db, sessionToken);
    if (Option.isNone(maybeSession)) return;
    const now = Date.now();
    await ctx.db.patch(maybeSession.value._id, { revokedAt: now });
    await enqueueAccountSessionRevoke(syncCtxOf(ctx), { accountId: maybeSession.value.accountId, sessionId: maybeSession.value._id, revokedAt: now });
    const maybeDevice = await documentOf(ctx.db, Option.fromUndefinedOr(maybeSession.value.deviceId));
    if (Option.isSome(maybeDevice)) await signOutDevice(ctx.db, maybeDevice.value._id, Option.some(ctx.scheduler));
  },
});
