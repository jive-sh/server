import { executableCaller } from "./model/signInCallers";
import { ConvexError, v, type Infer } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { action, internalAction, internalMutation, internalQuery, mutation, query, type ActionCtx, type DatabaseReader, type DatabaseWriter } from "./_generated/server";
import { registerApproval } from "./model/approvalDevices";
import { EVENTS_KEPT_MS } from "./model/deviceEvents";
import { ACTIVE_WITHIN_MS, insertDevice, isRecognisable, forgetDevice, joinDevices, liveSessionsOf, signOutDevice, turnOffApproval } from "./model/linkedDevices";
import { challengeFor, authorize } from "./keychain";
import { NO_LINKED_DEVICE, UPDATE_FOR_SESSIONS, requireSessionAdmin } from "./model/sessionAdmins";
import { OPEN_SIGNATURE_WINDOW_MS, checkInMessage, verifyMachineSignature } from "./model/machineKeys";
import { nicknameOf } from "./model/machines";
import { machineKeyNameOf } from "./model/naming";
import { NOT_SIGNED_IN, extendLiveSession } from "./model/sessions";
import { sha256Hex } from "./model/tokens";
import { coarseLocation, deviceEventKind, deviceEventOutcome, deviceKind, runningVersion } from "./schema";
import { coarseLocationOf, deviceWithKey, deviceWithSecret, eventsOf, isHeldByAnother, lastActiveOf, latestPasskeyProviderReport, nameOf, resolveAndExtendSession, resolveSession, sessionDevice, signedOutSince } from "./model/beforeOption";

/**
 * The devices signed in to the account (Alex, 2026-11-30: "there can be some indicator as to what the active devices are
 * and an ability to sign out certain devices and a login history for each device along with the rename flow"). Every
 * call acts on the account of the session it presents, and refuses another account's device as it refuses an unknown one.
 *
 * A device says what it is with a check-in (`http.ts`), which carries the address it came from: a phone's app or a
 * browser names itself by a secret only it holds, a computer's `jive-daemon` by a signature of its machine key. Nothing a
 * check-in says lets anyone in or makes a device trusted. Each valid check-in renews its live session.
 */

const NO_SUCH_DEVICE = "That device is not one of this account's devices.";
const NOT_A_COMPUTER = "Only a computer that has proved its key can be trusted.";

const deviceShown = v.object({
  deviceId: v.string(),
  /** Absent when nothing is known of it. */
  name: v.optional(v.string()),
  osName: v.optional(v.string()),
  /** A computer's: three words from its public key, which a copied name can't fake. */
  keyName: v.optional(v.string()),
  kind: deviceKind,
  /** Absent for a device trust does not apply to: one with no machine key. */
  trusted: v.optional(v.boolean()),
  thisDevice: v.boolean(),
  signedIn: v.boolean(),
  activeNow: v.boolean(),
  lastActiveAt: v.optional(v.number()),
  signedInAt: v.optional(v.number()),
  /** When a phone link let it in; absent for every other device. */
  phoneLinkedAt: v.optional(v.number()),
  ipAddress: v.optional(v.string()),
  location: v.optional(coarseLocation),
  sessionAdmin: v.boolean(),
  sessionStartedAt: v.optional(v.number()),
  /** Whether a live session on this device reported Jive enabled as an OS passkey provider; absent until reported. */
  passkeyProviderEnabled: v.optional(v.boolean()),
  /** When that live session last reported its OS passkey provider status. */
  passkeyProviderUpdatedAt: v.optional(v.number()),
});

/** The account's devices, the caller's own first, then the last active. A query, so asking does not extend the session. */
export const list = query({
  args: { sessionToken: v.string() },
  returns: v.object({ activeWithinMs: v.number(), devices: v.array(deviceShown) }),
  handler: async (ctx, { sessionToken }) => {
    const session = await resolveSession(ctx.db, sessionToken);
    if (session === null) throw new ConvexError(NOT_SIGNED_IN);
    const devices = await ctx.db.query("linkedDevices").withIndex("by_account", (q) => q.eq("accountId", session.accountId)).collect();
    const now = Date.now();
    const shown = await Promise.all(devices.map(async (device) => {
      const live = await liveSessionsOf(ctx.db, device._id);
      const signedIn = live.length > 0;
      const sessionStartedAt = device._id === session.deviceId ? session.createdAt
        : live.reduce<number | undefined>((latest, entry) => Math.max(latest ?? 0, entry.createdAt), undefined);
      // One nothing can recognise again will never sign in again: it leaves the list with its session.
      if (!signedIn && device.sessionAdmin !== true && !isRecognisable(device)) return undefined;
      const lastActiveAt = await lastActiveOf(ctx.db, device);
      const name = nameOf(device);
      const passkeyProvider = latestPasskeyProviderReport(live);
      return {
        deviceId: device._id as string,
        ...(name === undefined ? {} : { name }),
        ...(device.osName === undefined ? {} : { osName: device.osName }),
        ...(device.publicKey === undefined ? {} : { keyName: await machineKeyNameOf(device.publicKey), trusted: device.trusted }),
        kind: device.kind,
        thisDevice: device._id === session.deviceId,
        signedIn,
        activeNow: signedIn && lastActiveAt !== undefined && lastActiveAt > now - ACTIVE_WITHIN_MS,
        ...(lastActiveAt === undefined ? {} : { lastActiveAt }),
        ...(device.lastSignedInAt === undefined ? {} : { signedInAt: device.lastSignedInAt }),
        ...(device.phoneLinkedAt === undefined ? {} : { phoneLinkedAt: device.phoneLinkedAt }),
        ...(device.lastIpAddress === undefined ? {} : { ipAddress: device.lastIpAddress }),
        ...(device.lastLocation === undefined ? {} : { location: device.lastLocation }),
        sessionAdmin: device.sessionAdmin === true,
        ...(sessionStartedAt === undefined ? {} : { sessionStartedAt }),
        ...(passkeyProvider === undefined ? {} : {
          passkeyProviderEnabled: passkeyProvider.enabled,
          ...(passkeyProvider.updatedAt === undefined ? {} : { passkeyProviderUpdatedAt: passkeyProvider.updatedAt }),
        }),
      };
    }));
    return {
      activeWithinMs: ACTIVE_WITHIN_MS,
      devices: shown.filter((device) => device !== undefined)
        .sort((a, b) => Number(b.thisDevice) - Number(a.thisDevice) || (b.lastActiveAt ?? 0) - (a.lastActiveAt ?? 0)),
    };
  },
});

/** The account's device `deviceId` names; refuses one of another account. */
async function deviceOf(db: DatabaseReader, input: { readonly accountId: Id<"accounts">; readonly deviceId: string }): Promise<Doc<"linkedDevices">> {
  const id = db.normalizeId("linkedDevices", input.deviceId);
  const device = id === null ? null : await db.get(id);
  if (device === null || device.accountId !== input.accountId) throw new ConvexError(NO_SUCH_DEVICE);
  return device;
}

/** `deviceOf` for a call that changes it, after extending the session. */
async function ownDevice(db: DatabaseWriter, input: { readonly sessionToken: string; readonly deviceId: string }): Promise<Doc<"linkedDevices">> {
  const session = await resolveAndExtendSession(db, input.sessionToken);
  if (session === null) throw new ConvexError(NOT_SIGNED_IN);
  return await deviceOf(db, { accountId: session.accountId, deviceId: input.deviceId });
}

/** How many entries of each outcome one call answers with, so unanswered requests never crowd out the rest. */
const HISTORY_SHOWN = 50;

/** The device's sign-ins and requests, newest first. */
export const history = query({
  args: { sessionToken: v.string(), deviceId: v.string() },
  returns: v.array(v.object({
    at: v.number(),
    event: deviceEventKind,
    outcome: deviceEventOutcome,
    ipAddress: v.optional(v.string()),
    location: v.optional(coarseLocation),
    /** Each program that asked, as its process chain, the direct caller last. */
    programs: v.optional(v.array(v.array(v.string()))),
    /** The device whose passkey approved or refused it; absent while that is not known. */
    approvedBy: v.optional(v.object({ deviceId: v.string(), name: v.optional(v.string()) })),
  })),
  handler: async (ctx, { sessionToken, deviceId }) => {
    const session = await resolveSession(ctx.db, sessionToken);
    if (session === null) throw new ConvexError(NOT_SIGNED_IN);
    const device = await deviceOf(ctx.db, { accountId: session.accountId, deviceId });
    const outcomes = ["signedIn", "approved", "refused", "pending", "expired"] as const;
    const each = await Promise.all(outcomes.map((outcome) => eventsOf(ctx.db, { accountId: session.accountId, deviceId: device._id, outcome }).take(HISTORY_SHOWN)));
    const events = each.flat().filter(({ at }) => at > Date.now() - EVENTS_KEPT_MS).sort((a, b) => b.at - a.at);
    return await Promise.all(events.map(async (event) => {
      const decider = event.decidedBySessionId === undefined ? null : await ctx.db.get(event.decidedBySessionId);
      const deciding = decider?.deviceId === undefined ? null : await ctx.db.get(decider.deviceId);
      const name = deciding === null ? undefined : nameOf(deciding);
      return {
        at: event.at,
        event: event.event,
        outcome: event.outcome,
        ...(event.ipAddress === undefined ? {} : { ipAddress: event.ipAddress }),
        ...(event.location === undefined ? {} : { location: event.location }),
        ...(event.callers === undefined ? {} : { programs: event.callers.map(caller => executableCaller(caller).programs) }),
        ...(deciding === null ? {} : { approvedBy: { deviceId: deciding._id as string, ...(name === undefined ? {} : { name }) } }),
      };
    }));
  },
});

/** Changes the device's nickname and leaves its trust as it is; a blank one goes back to the name it reports. */
export const rename = mutation({
  args: { sessionToken: v.string(), deviceId: v.string(), name: v.string() },
  returns: v.null(),
  handler: async (ctx, { sessionToken, deviceId, name }) => {
    const device = await ownDevice(ctx.db, { sessionToken, deviceId });
    await renameDevice(ctx.db, { device, nickname: name });
    return null;
  },
});

async function renameDevice(db: DatabaseWriter, input: { readonly device: Doc<"linkedDevices">; readonly nickname: string }): Promise<void> {
  const nickname = nicknameOf({ typed: input.nickname, fallback: "" });
  await db.patch(input.device._id, { nickname: nickname === "" ? undefined : nickname });
}

/** A caller can manage itself. Managing another device first requires the role on the caller's device. */
async function managedDevice(db: DatabaseWriter, input: { sessionToken: string; deviceId: string; requireOther?: boolean }): Promise<Doc<"linkedDevices">> {
  const session = await resolveSession(db, input.sessionToken);
  if (session === null) throw new ConvexError(NOT_SIGNED_IN);
  const self = session.deviceId === input.deviceId;
  if (input.requireOther && self) throw new ConvexError("Sign out of this device to end its own session.");
  if (!self) await requireSessionAdmin(db, session);
  const device = await deviceOf(db, { accountId: session.accountId, deviceId: input.deviceId });
  if (!self) await extendLiveSession(db, session);
  return device;
}

/** Signs out this device or, for a session admin, another device on the same account. */
export const signOut = mutation({
  args: { sessionToken: v.string(), deviceId: v.string() },
  returns: v.object({ sessionsEnded: v.number() }),
  handler: async (ctx, args) => {
    const device = await managedDevice(ctx.db, args);
    return { sessionsEnded: await signOutDevice(ctx.db, device._id) };
  },
});

export const turnOffSessionAdmin = mutation({
  args: { sessionToken: v.string(), deviceId: v.string() },
  returns: v.null(),
  handler: async (ctx, args) => {
    const device = await managedDevice(ctx.db, args);
    await turnOffApproval(ctx.db, device._id);
    await ctx.db.patch(device._id, { sessionAdmin: false });
    return null;
  },
});

export const forget = mutation({
  args: { sessionToken: v.string(), deviceId: v.string() },
  returns: v.null(),
  handler: async (ctx, args) => {
    const device = await managedDevice(ctx.db, { ...args, requireOther: true });
    await forgetDevice(ctx.db, device);
    return null;
  },
});

export const sessionAdminSubject = internalQuery({
  args: { sessionToken: v.string() },
  returns: v.id("linkedDevices"),
  handler: async (ctx, { sessionToken }) => {
    const session = await resolveSession(ctx.db, sessionToken);
    if (session === null) throw new ConvexError(NOT_SIGNED_IN);
    const device = await sessionDevice(ctx.db, session);
    if (device === null || !isRecognisable(device)) throw new ConvexError(NO_LINKED_DEVICE);
    return device._id;
  },
});

export const sessionAdminChallenge = action({
  args: { sessionToken: v.string() },
  returns: v.object({ options: v.any() }),
  handler: async (ctx, { sessionToken }): Promise<{ options: unknown }> => {
    const deviceId = await ctx.runQuery(internal.linkedDevices.sessionAdminSubject, { sessionToken });
    return await challengeFor(ctx, { sessionToken, deviceId, purpose: "enableSessionAdmin" });
  },
});

export const turnOnSessionAdmin = action({
  args: { sessionToken: v.string(), challenge: v.string(), response: v.any(), expoPushToken: v.optional(v.string()) },
  returns: v.null(),
  handler: async (ctx, { sessionToken, challenge, response, expoPushToken }): Promise<null> => {
    const deviceId = await ctx.runQuery(internal.linkedDevices.sessionAdminSubject, { sessionToken });
    const { passkeyId } = await authorize(ctx, { sessionToken, deviceId, challenge, response, purpose: "enableSessionAdmin" });
    return await ctx.runMutation(internal.linkedDevices.grantSessionAdmin, { sessionToken, deviceId, passkeyId, expoPushToken });
  },
});

export const grantSessionAdmin = internalMutation({
  args: { sessionToken: v.string(), deviceId: v.id("linkedDevices"), passkeyId: v.id("passkeys"), expoPushToken: v.optional(v.string()) },
  returns: v.null(),
  handler: async (ctx, { sessionToken, deviceId, passkeyId, expoPushToken }) => {
    const session = await resolveSession(ctx.db, sessionToken);
    if (session === null) throw new ConvexError(NOT_SIGNED_IN);
    const device = await sessionDevice(ctx.db, session);
    const passkey = await ctx.db.get(passkeyId);
    if (device?._id !== deviceId || !isRecognisable(device) || passkey?.accountId !== session.accountId) {
      throw new ConvexError("This passkey prompt expired. Try again.");
    }
    if (expoPushToken !== undefined) await registerApproval(ctx.db, { session, expoPushToken, label: nameOf(device) ?? "" });
    await ctx.db.patch(deviceId, { sessionAdmin: true });
    await ctx.db.patch(passkeyId, { lastUsedAt: Date.now() });
    await extendLiveSession(ctx.db, session);
    return null;
  },
});

// Keep these function names for older clients so they see an update instruction.
export const turnOffRemoteApproval = mutation({
  args: { sessionToken: v.string(), deviceId: v.string() },
  returns: v.null(),
  handler: () => { throw new ConvexError(UPDATE_FOR_SESSIONS); },
});

export const turnOnRemoteApproval = mutation({
  args: { sessionToken: v.string(), expoPushToken: v.string() },
  returns: v.null(),
  handler: () => { throw new ConvexError(UPDATE_FOR_SESSIONS); },
});

/** Trusts the computer under `nickname`, as ticking "Trust this machine" on a sign-in request does. */
export const trust = mutation({
  args: { sessionToken: v.string(), deviceId: v.string(), nickname: v.string() },
  returns: v.null(),
  handler: async (ctx, { sessionToken, deviceId, nickname }) => {
    const device = await ownDevice(ctx.db, { sessionToken, deviceId });
    if (device.publicKey === undefined) throw new ConvexError(NOT_A_COMPUTER);
    await renameDevice(ctx.db, { device, nickname });
    await ctx.db.patch(device._id, { trusted: true });
    return null;
  },
});

/** Stops trusting the computer; it keeps its nickname, and its next sign-in request shows ⚠ untrusted. */
export const untrust = mutation({
  args: { sessionToken: v.string(), deviceId: v.string() },
  returns: v.null(),
  handler: async (ctx, { sessionToken, deviceId }) => {
    const device = await ownDevice(ctx.db, { sessionToken, deviceId });
    await ctx.db.patch(device._id, { trusted: false });
    return null;
  },
});

/** What a check-in says the device is: a computer by its key, whose proof the action checked, or a phone or browser by its secret. */
const identity = v.union(
  v.object({ kind: v.literal("computer"), publicKey: v.string(), keyStorage: v.string(), osName: v.string() }),
  v.object({ kind: v.union(v.literal("phone"), v.literal("browser")), secretHash: v.string(), osName: v.string(), expoPushToken: v.optional(v.string()), running: v.optional(runningVersion) }),
);
const outcome = v.union(v.object({ status: v.literal("recorded") }), v.object({ status: v.literal("refused"), reason: v.string() }));
type Outcome = { readonly status: "recorded" } | { readonly status: "refused"; readonly reason: string };

const NO_LIVE_SESSION = { status: "refused", reason: NOT_SIGNED_IN } as const;
const ANOTHER_DEVICE = { status: "refused", reason: "that session belongs to another device" } as const;

/** A device secret: at least 32 bytes in base64url. */
const DEVICE_SECRET = /^[A-Za-z0-9_-]{43,128}$/;
const trimmedName = (name: string) => name.trim().slice(0, 80);

/** What a device says it runs, each name cut to the length `trimmedName` allows. */
const boundedRunning = ({ release, app }: Infer<typeof runningVersion>): Infer<typeof runningVersion> => ({
  release: trimmedName(release),
  ...(app === undefined ? {} : {
    app: {
      runtime: trimmedName(app.runtime),
      ...(app.channel === undefined ? {} : { channel: trimmedName(app.channel) }),
      ...(app.update === undefined ? {} : { update: { id: trimmedName(app.update.id), publishedAt: app.update.publishedAt } }),
      ...(app.updateCheck === undefined ? {} : { updateCheck: trimmedName(app.updateCheck) }),
    },
  }),
});

/** A phone's app or a browser reports itself; `http.ts` calls it with the address the report came from. */
export const checkInWithSecret = internalAction({
  args: {
    sessionToken: v.string(),
    deviceSecret: v.string(),
    kind: v.union(v.literal("phone"), v.literal("browser")),
    osName: v.string(),
    expoPushToken: v.optional(v.string()),
    running: v.optional(runningVersion),
    ipAddress: v.optional(v.string()),
  },
  returns: outcome,
  handler: async (ctx, { sessionToken, deviceSecret, kind, osName, expoPushToken, running, ipAddress }): Promise<Outcome> => {
    if (!DEVICE_SECRET.test(deviceSecret)) return { status: "refused", reason: "deviceSecret must be at least 32 random bytes, base64url" };
    const device = {
      kind, secretHash: await sha256Hex(deviceSecret), osName: trimmedName(osName),
      ...(expoPushToken === undefined ? {} : { expoPushToken }),
      ...(running === undefined ? {} : { running: boundedRunning(running) }),
    };
    const where = await placeOf(ctx, { sessionToken, ipAddress });
    if (where === null) return NO_LIVE_SESSION;
    return await ctx.runMutation(internal.linkedDevices.checkIn, { sessionToken, device, ...where });
  },
});

/** A computer's `jive-daemon` reports itself over the session it has, signed with the machine's key. */
export const checkInWithKey = internalAction({
  args: {
    sessionToken: v.string(),
    machine: v.object({ publicKey: v.string(), osName: v.string(), keyStorage: v.string() }),
    signedAt: v.number(),
    signature: v.string(),
    ipAddress: v.optional(v.string()),
  },
  returns: outcome,
  handler: async (ctx, { sessionToken, machine, signedAt, signature, ipAddress }): Promise<Outcome> => {
    if (Math.abs(Date.now() - signedAt) > OPEN_SIGNATURE_WINDOW_MS) return { status: "refused", reason: "the machine's clock is more than 5 minutes from Jive's" };
    const message = checkInMessage({ ...machine, signedAt, sessionTokenHash: await sha256Hex(sessionToken) });
    if (!await verifyMachineSignature({ publicKey: machine.publicKey, message, signature })) {
      return { status: "refused", reason: "the check-in was not signed by the machine key it names" };
    }
    const where = await placeOf(ctx, { sessionToken, ipAddress });
    if (where === null) return NO_LIVE_SESSION;
    const device = { kind: "computer" as const, publicKey: machine.publicKey, keyStorage: machine.keyStorage.slice(0, 40), osName: trimmedName(machine.osName) };
    return await ctx.runMutation(internal.linkedDevices.checkIn, { sessionToken, device, ...where });
  },
});

/** The address a check-in came from and its place, looked up only for a live session and an address not placed yet; null when no session is live. */
async function placeOf(ctx: Pick<ActionCtx, "runQuery">, input: {
  readonly sessionToken: string;
  readonly ipAddress: string | undefined;
}): Promise<{ ipAddress?: string; location?: NonNullable<LastSeen["location"]> } | null> {
  const last: LastSeen | null = await ctx.runQuery(internal.linkedDevices.lastSeenBySession, { sessionToken: input.sessionToken });
  if (last === null) return null;
  if (input.ipAddress === undefined) return {};
  const location = last.ipAddress === input.ipAddress && last.location !== undefined ? last.location : await coarseLocationOf(input.ipAddress);
  return { ipAddress: input.ipAddress, ...(location === undefined ? {} : { location }) };
}

interface LastSeen {
  readonly ipAddress?: string;
  readonly location?: { city?: string; region?: string; countryCode?: string; latitude: number; longitude: number };
}

export const lastSeenBySession = internalQuery({
  args: { sessionToken: v.string() },
  returns: v.union(v.null(), v.object({ ipAddress: v.optional(v.string()), location: v.optional(coarseLocation) })),
  handler: async (ctx, { sessionToken }) => {
    const session = await resolveSession(ctx.db, sessionToken);
    if (session === null) return null;
    const device = session.deviceId === undefined ? null : await ctx.db.get(session.deviceId);
    return {
      ...(device?.lastIpAddress === undefined ? {} : { ipAddress: device.lastIpAddress }),
      ...(device?.lastLocation === undefined ? {} : { location: device.lastLocation }),
    };
  },
});

/**
 * Records what a device reported on the session's device. A session whose device nothing identifies yet becomes the
 * reported one, joining the device the account already knows by that key or secret. A session whose device is identified
 * stays with it: the same key or secret updates it, and another is refused, so a copied token can't move to, rename or
 * hide in another device. A successful check-in renews its live session.
 */
export const checkIn = internalMutation({
  args: { sessionToken: v.string(), device: identity, ipAddress: v.optional(v.string()), location: v.optional(coarseLocation) },
  returns: outcome,
  handler: async (ctx, { sessionToken, device, ipAddress, location }): Promise<Outcome> => {
    const session = await resolveSession(ctx.db, sessionToken);
    if (session === null) return NO_LIVE_SESSION;
    const { accountId } = session;
    const now = Date.now();
    const current = session.deviceId === undefined ? null : await ctx.db.get(session.deviceId);
    const proof = device.kind === "computer" ? { publicKey: device.publicKey } : { secretHash: device.secretHash };
    const isReported = (known: Doc<"linkedDevices">) =>
      device.kind === "computer" ? known.publicKey === device.publicKey : known.secretHash === device.secretHash;
    if (current !== null && isRecognisable(current) && !isReported(current)) return ANOTHER_DEVICE;
    const known = device.kind === "computer"
      ? await deviceWithKey(ctx.db, { accountId, publicKey: device.publicKey })
      : await deviceWithSecret(ctx.db, { accountId, secretHash: device.secretHash });
    // A session of this device that was not known to be when it was signed out ends now, as it would have then.
    if (known !== null && known._id !== current?._id && signedOutSince(known, session.createdAt)) {
      await ctx.db.patch(session._id, { deviceId: known._id, revokedAt: now });
      if (current !== null) await joinDevices(ctx.db, { from: current, into: known });
      return NO_LIVE_SESSION;
    }
    const deviceId = known?._id ?? current?._id ?? await insertDevice(ctx.db, { accountId, kind: device.kind, trusted: false, firstSeenAt: session.createdAt, lastSignedInAt: session.createdAt });
    if (session.deviceId !== deviceId) {
      if (current !== null && known !== null) await joinDevices(ctx.db, { from: current, into: known });
      await ctx.db.patch(session._id, { deviceId });
    }
    await ctx.db.patch(deviceId, {
      ...proof,
      kind: device.kind,
      ...(device.osName === "" ? {} : { osName: device.osName }),
      ...(device.kind === "computer" ? { keyStorage: device.keyStorage } : {}),
      ...(device.kind !== "computer" && device.running !== undefined ? { running: device.running } : {}),
      lastCheckInAt: now,
      lastIpAddress: ipAddress,
      lastLocation: location,
    });
    const signedIn = await ctx.db.query("deviceEvents").withIndex("by_session", (q) => q.eq("sessionId", session._id)).first();
    if (signedIn !== null && signedIn.ipAddress === undefined && ipAddress !== undefined) {
      await ctx.db.patch(signedIn._id, { ipAddress, ...(location === undefined ? {} : { location }) });
    }
    if (device.kind === "phone" && device.expoPushToken !== undefined) {
      await takeApproval(ctx.db, { accountId, deviceId, expoPushToken: device.expoPushToken });
    }
    await extendLiveSession(ctx.db, session);
    return { status: "recorded" };
  },
});

/**
 * A phone that turned on approval before it had a row of its own: its registration, which only it knows the push token
 * of, joins its row. A registration of another account, or one `isHeldByAnother` device, is left alone; no session moves with it,
 * and the row it leaves goes only when nothing else is in it.
 */
async function takeApproval(db: DatabaseWriter, input: { readonly accountId: Id<"accounts">; readonly deviceId: Id<"linkedDevices">; readonly expoPushToken: string }): Promise<void> {
  const approval = await db.query("approvalDevices").withIndex("by_expo_push_token", (q) => q.eq("expoPushToken", input.expoPushToken)).unique();
  if (approval === null || approval.accountId !== input.accountId || approval.deviceId === input.deviceId) return;
  if (await isHeldByAnother(db, { approval, deviceId: input.deviceId })) return;
  const before = approval.deviceId === undefined ? null : await db.get(approval.deviceId);
  const legacyAdmin = approval.deviceId === undefined || (before !== null && before.sessionAdmin !== false
    && !signedOutSince(before, approval.createdAt));
  await db.patch(approval._id, { deviceId: input.deviceId });
  if (legacyAdmin) await db.patch(input.deviceId, { sessionAdmin: true });
  if (before === null) return;
  await db.patch(before._id, { sessionAdmin: false });
  const session = await db.query("sessions").withIndex("by_device_and_expiry", (q) => q.eq("deviceId", before._id)).first();
  if (session === null) await db.delete(before._id);
}

/**
 * Run by every deploy: gives each live session and phone approval registered before 0.26.0 a device of its own, with only
 * what is known of it, and moves each row of `machines` to `linkedDevices`. Running it again changes nothing.
 */
export const backfill = internalMutation({
  args: {},
  returns: v.object({ sessions: v.number(), machines: v.number(), approvalDevices: v.number() }),
  handler: async (ctx) => {
    const live = await ctx.db.query("sessions").withIndex("by_expiry", (q) => q.gt("expiresAt", Date.now())).collect();
    let sessions = 0;
    for (const session of live) {
      if (session.revokedAt !== undefined || session.deviceId !== undefined) continue;
      const deviceId = await insertDevice(ctx.db, { accountId: session.accountId, kind: "unknown", trusted: false, firstSeenAt: session.createdAt, lastSignedInAt: session.createdAt });
      // No passkey had ever been removed, so when the account had one when the session opened, that one opened it.
      const passkeys = await ctx.db.query("passkeys").withIndex("by_account", (q) => q.eq("accountId", session.accountId)).collect();
      const candidates = passkeys.filter(({ createdAt }) => createdAt <= session.createdAt);
      await ctx.db.patch(session._id, { deviceId, ...(candidates.length === 1 ? { passkeyId: candidates[0]!._id } : {}) });
      sessions += 1;
    }
    const machines = await ctx.db.query("machines").collect();
    for (const machine of machines) {
      const nickname = machine.osName !== undefined && machine.osName === machine.name ? {} : { nickname: machine.name };
      const known = await deviceWithKey(ctx.db, { accountId: machine.accountId, publicKey: machine.publicKey });
      if (known !== null) await ctx.db.patch(known._id, { trusted: known.trusted || machine.trusted, ...(known.nickname === undefined ? nickname : {}), firstSeenAt: Math.min(known.firstSeenAt, machine.firstApprovedAt) });
      else {
        await insertDevice(ctx.db, {
          accountId: machine.accountId,
          kind: "computer",
          publicKey: machine.publicKey,
          keyStorage: machine.keyStorage,
          trusted: machine.trusted,
          firstSeenAt: machine.firstApprovedAt,
          lastSignedInAt: machine.lastApprovedAt,
          ...nickname,
          ...(machine.osName === undefined ? {} : { osName: machine.osName }),
          ...(machine.lastLocation === undefined ? {} : { lastLocation: machine.lastLocation }),
        });
      }
      await ctx.db.delete(machine._id);
    }
    let approvalDevices = 0;
    for (const approval of await ctx.db.query("approvalDevices").collect()) {
      if (approval.deviceId !== undefined) continue;
      const deviceId = await insertDevice(ctx.db, { accountId: approval.accountId, kind: "phone", osName: approval.label, trusted: false, sessionAdmin: true, firstSeenAt: approval.createdAt });
      await ctx.db.patch(approval._id, { deviceId });
      approvalDevices += 1;
    }
    return { sessions, machines: machines.length, approvalDevices };
  },
});

/** Preserve the devices that already received remote approvals. Explicit off values survive later deploys. */
export const migrateSessionAdmins = internalMutation({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    // Older registrations had no link to a device. Keep their role on a placeholder until the phone checks in.
    for (const approval of await ctx.db.query("approvalDevices").collect()) {
      const holder = approval.deviceId === undefined ? null : await ctx.db.get(approval.deviceId);
      if (holder === null && approval.deviceId === undefined) {
        const deviceId = await insertDevice(ctx.db, { accountId: approval.accountId, kind: "phone", trusted: false,
          sessionAdmin: true, osName: approval.label, firstSeenAt: approval.createdAt });
        await ctx.db.patch(approval._id, { deviceId });
      }
    }
    for (const device of await ctx.db.query("linkedDevices").collect()) {
      if (device.sessionAdmin !== undefined) continue;
      const approvals = await ctx.db.query("approvalDevices").withIndex("by_device", (q) => q.eq("deviceId", device._id)).collect();
      await ctx.db.patch(device._id, { sessionAdmin: approvals.some((approval) =>
        approval.accountId === device.accountId && !signedOutSince(device, approval.createdAt)) });
    }
    return null;
  },
});

export const migrateSessionAdminsOnDeploy = internalAction({
  args: { sourceCommitSha: v.string(), environment: v.string() },
  returns: v.null(),
  handler: (ctx): Promise<null> => ctx.runMutation(internal.linkedDevices.migrateSessionAdmins, {}),
});

export const phoneCheckInsSummary = v.object({
  phones: v.number(),
  lastAt: v.optional(v.number()),
  /** Each version phones said they run, with how many run it and when the last of them checked in, the latest first; never which phone. */
  running: v.array(v.object({ running: runningVersion, phones: v.number(), lastAt: v.number() })),
});

/**
 * For checking that a release reached the phones, printed in a public repository's logs (`phone-check-ins.yml`): how
 * many phones checked in, when the last one did, and how many run each version, with nothing that names a phone.
 */
export const phoneCheckIns = internalQuery({
  args: {},
  returns: phoneCheckInsSummary,
  handler: async (ctx) => {
    const phones = (await ctx.db.query("linkedDevices").collect()).filter(({ kind, lastCheckInAt }) => kind === "phone" && lastCheckInAt !== undefined);
    const times = phones.map(({ lastCheckInAt }) => lastCheckInAt!);
    const byVersion = new Map<string, { running: Infer<typeof runningVersion>; phones: number; lastAt: number }>();
    for (const { running, lastCheckInAt } of phones) {
      if (running === undefined) continue;
      const key = JSON.stringify([running.release, running.app?.runtime, running.app?.channel, running.app?.update?.id, running.app?.update?.publishedAt, running.app?.updateCheck]);
      const seen = byVersion.get(key);
      byVersion.set(key, seen === undefined
        ? { running, phones: 1, lastAt: lastCheckInAt! }
        : { running, phones: seen.phones + 1, lastAt: Math.max(seen.lastAt, lastCheckInAt!) });
    }
    const running = [...byVersion.values()].sort((a, b) => b.lastAt - a.lastAt);
    return { phones: times.length, ...(times.length === 0 ? {} : { lastAt: Math.max(...times) }), running };
  },
});

/** How many rows one step of `prune` reads of each table; it schedules the next step until it has read them all. */
const PRUNED_AT_ONCE = 200;

/**
 * Run daily (`crons.ts`), each step paging with the first one's `before`, the bound its cursor belongs to: deletes history older than `EVENTS_KEPT_MS`, and devices unused for as long that nothing
 * recognises, nobody named and no approval is registered for.
 */
export const prune = internalMutation({
  args: { page: v.optional(v.object({ before: v.number(), cursor: v.union(v.null(), v.string()) })) },
  returns: v.null(),
  handler: async (ctx, { page: asked }) => {
    const { before, cursor } = asked ?? { before: Date.now() - EVENTS_KEPT_MS, cursor: null };
    const oldEvents = await ctx.db.query("deviceEvents").withIndex("by_time", (q) => q.lt("at", before)).take(PRUNED_AT_ONCE);
    for (const event of oldEvents) await ctx.db.delete(event._id);
    const page = await ctx.db.query("linkedDevices").withIndex("by_creation_time", (q) => q.lt("_creationTime", before))
      .paginate({ numItems: PRUNED_AT_ONCE, cursor });
    if (oldEvents.length === PRUNED_AT_ONCE || !page.isDone) {
      // The last page is read again while only events are left; nothing on it is deleted twice.
      await ctx.scheduler.runAfter(0, internal.linkedDevices.prune, { page: { before, cursor: page.isDone ? cursor : page.continueCursor } });
    }
    for (const device of page.page) {
      if (isRecognisable(device) || device.nickname !== undefined) continue;
      if ((await lastActiveOf(ctx.db, device) ?? 0) >= before || (await liveSessionsOf(ctx.db, device._id)).length > 0) continue;
      if (await ctx.db.query("approvalDevices").withIndex("by_device", (q) => q.eq("deviceId", device._id)).first() !== null) continue;
      if (await ctx.db.query("deviceEvents").withIndex("by_device", (q) => q.eq("deviceId", device._id)).first() !== null) continue;
      await ctx.db.delete(device._id);
    }
    return null;
  },
});
