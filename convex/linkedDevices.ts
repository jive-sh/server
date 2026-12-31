import { executableCaller } from "./model/signInCallers";
import { ConvexError, v, type Infer } from "convex/values";
import { Array as Arr, Option, Schema, Struct, pipe } from "effect";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import {
  action,
  internalAction,
  internalMutation,
  internalQuery,
  mutation,
  query,
  type ActionCtx,
  type DatabaseReader,
  type DatabaseWriter,
} from "./_generated/server";
import { placeOfAddress } from "./model/ipLocation";
import { isHeldByAnother, registerApproval, registrationWithToken } from "./model/approvalDevices";
import { EVENTS_KEPT_MS, eventsOf } from "./model/deviceEvents";
import { documentOf } from "./model/documents";
import {
  ACTIVE_WITHIN_MS,
  changeNickname,
  computerWithKey,
  deviceHoldingSecret,
  insertDevice,
  isRecognisable,
  isSessionAdmin,
  forgetDevice,
  joinDevices,
  lastUseOf,
  lastingDevicesOf,
  shownNameOf,
  signOutDevice,
  signedOutSince,
  turnOffApproval,
} from "./model/linkedDevices";
import { challengeFor, authorize } from "./keychain";
import { NO_LINKED_DEVICE, UPDATE_FOR_SESSIONS, deviceOfSession, requireSessionAdmin } from "./model/sessionAdmins";
import { OPEN_SIGNATURE_WINDOW_MS, checkInMessage, verifyMachineSignature } from "./model/machineKeys";
import { typedNickname } from "./model/machines";
import { machineKeyNameOf } from "./model/naming";
import { optionalField } from "./model/optionalField";
import { passkeysOf } from "./model/passkeys";
import {
  NOT_SIGNED_IN,
  extendLiveSession,
  extendedSession,
  isOnDevice,
  isSignedIn,
  liveSession,
  liveSessionsOfAccount,
  liveSessionsOnDevice,
  newestPasskeyProviderReport,
  notSignedIn,
  sessionsByDevice,
} from "./model/sessions";
import { enqueueAccountSessionRevoke, syncCtxOf } from "./model/sessionSync";
import { sha256Hex } from "./model/tokens";
import { coarseLocation, deviceEventKind, deviceEventOutcome, deviceKind, runningVersion } from "./schema";

/**
 * The devices signed in to the account (Alex, 2026-11-30: "there can be some indicator as to what the active devices are
 * and an ability to sign out certain devices and a login history for each device along with the rename flow"). Every
 * call acts on the account of the session it presents, and refuses another account's device as it refuses an unknown one.
 *
 * A device says what it is with a check-in (`http.ts`), which carries the address it came from: a phone's app or a
 * browser names itself by a secret only it holds, a computer's `jive-daemon` by a signature of its machine key. Nothing a
 * check-in says lets anyone in or makes a device trusted. Each valid check-in renews its live session.
 */

const noSuchDevice = () => new ConvexError("That device is not one of this account's devices.");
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

/** The device as the caller's list shows it, with the live sessions it has. */
async function showDevice(
  db: DatabaseReader,
  input: { readonly device: Doc<"linkedDevices">; readonly live: ReadonlyArray<Doc<"sessions">>; readonly caller: Doc<"sessions"> },
) {
  const { device, live, caller } = input;
  const signedIn = live.length > 0;
  const thisDevice = isOnDevice(caller, device._id);
  const maybeStartedAt = thisDevice
    ? Option.some(caller.createdAt)
    : signedIn
      ? Option.some(Math.max(...live.map(({ createdAt }) => createdAt)))
      : Option.none();
  const maybeActiveAt = await lastUseOf(db, device);
  const maybePublicKey = Option.fromUndefinedOr(device.publicKey);
  const maybeKeyName = Option.isNone(maybePublicKey) ? Option.none() : Option.some(await machineKeyNameOf(maybePublicKey.value));
  return {
    // One never used comes last among the others.
    lastActiveAt: Option.getOrElse(maybeActiveAt, () => 0),
    shown: {
      deviceId: device._id,
      ...optionalField("name", shownNameOf(device)),
      ...Struct.pick(device, ["osName", "phoneLinkedAt"]),
      ...Option.match(maybeKeyName, { onNone: () => ({}), onSome: (keyName) => ({ keyName, trusted: device.trusted }) }),
      kind: device.kind,
      thisDevice,
      signedIn,
      activeNow: signedIn && Option.exists(maybeActiveAt, (at) => at > Date.now() - ACTIVE_WITHIN_MS),
      ...optionalField("lastActiveAt", maybeActiveAt),
      ...optionalField("signedInAt", Option.fromUndefinedOr(device.lastSignedInAt)),
      ...optionalField("ipAddress", Option.fromUndefinedOr(device.lastIpAddress)),
      ...optionalField("location", Option.fromUndefinedOr(device.lastLocation)),
      sessionAdmin: isSessionAdmin(device),
      ...optionalField("sessionStartedAt", maybeStartedAt),
      ...Option.match(newestPasskeyProviderReport(live), {
        onNone: () => ({}),
        onSome: ({ enabled, maybeUpdatedAt }) => ({ passkeyProviderEnabled: enabled, ...optionalField("passkeyProviderUpdatedAt", maybeUpdatedAt) }),
      }),
    },
  };
}

/**
 * The account's devices, the caller's own first, then the last active. A query, so asking does not extend the session.
 * One nothing can recognise again will never sign in again: it leaves the list with its session.
 */
export const list = query({
  args: { sessionToken: v.string() },
  returns: v.object({ activeWithinMs: v.number(), devices: v.array(deviceShown) }),
  handler: async (ctx, { sessionToken }) => {
    const session = Option.getOrThrowWith(await liveSession(ctx.db, sessionToken), notSignedIn);
    const { accountId } = session;
    const live = await liveSessionsOfAccount(ctx.db, accountId);
    const devices = await lastingDevicesOf(ctx.db, { accountId, live });
    const liveOn = sessionsByDevice(live);
    const listed = await Promise.all(
      devices.map((device) =>
        showDevice(ctx.db, { device, live: Option.getOrElse(Option.fromUndefinedOr(liveOn.get(device._id)), () => []), caller: session }),
      ),
    );
    return {
      activeWithinMs: ACTIVE_WITHIN_MS,
      devices: listed.sort((a, b) => Number(b.shown.thisDevice) - Number(a.shown.thisDevice) || b.lastActiveAt - a.lastActiveAt).map(({ shown }) => shown),
    };
  },
});

/** The account's device `deviceId` names; refuses one of another account. */
async function deviceOf(db: DatabaseReader, input: { readonly accountId: Id<"accounts">; readonly deviceId: string }): Promise<Doc<"linkedDevices">> {
  const maybeDevice = await documentOf(db, Option.fromNullOr(db.normalizeId("linkedDevices", input.deviceId)));
  return Option.getOrThrowWith(
    Option.filter(maybeDevice, (device) => device.accountId === input.accountId),
    noSuchDevice,
  );
}

/** `deviceOf` for a call that changes it, after extending the session. */
async function ownDevice(db: DatabaseWriter, input: { readonly sessionToken: string; readonly deviceId: string }): Promise<Doc<"linkedDevices">> {
  const session = Option.getOrThrowWith(await extendedSession(db, input.sessionToken), notSignedIn);
  return await deviceOf(db, { accountId: session.accountId, deviceId: input.deviceId });
}

/** How many entries of each outcome one call answers with, so unanswered requests never crowd out the rest. */
const HISTORY_SHOWN = 50;

/** The device's sign-ins and requests, newest first. */
export const history = query({
  args: { sessionToken: v.string(), deviceId: v.string() },
  returns: v.array(
    v.object({
      at: v.number(),
      event: deviceEventKind,
      outcome: deviceEventOutcome,
      ipAddress: v.optional(v.string()),
      location: v.optional(coarseLocation),
      /** Each program that asked, as its process chain, the direct caller last. */
      programs: v.optional(v.array(v.array(v.string()))),
      /** The device whose passkey approved or refused it; absent while that is not known. */
      approvedBy: v.optional(v.object({ deviceId: v.string(), name: v.optional(v.string()) })),
    }),
  ),
  handler: async (ctx, { sessionToken, deviceId }) => {
    const { accountId } = Option.getOrThrowWith(await liveSession(ctx.db, sessionToken), notSignedIn);
    const device = await deviceOf(ctx.db, { accountId, deviceId });
    const outcomes = ["signedIn", "approved", "refused", "pending", "expired"] as const;
    const each = await Promise.all(
      outcomes.map((outcome) => eventsOf(ctx.db, { accountId, maybeDeviceId: Option.some(device._id), outcome }).take(HISTORY_SHOWN)),
    );
    const events = each
      .flat()
      .filter(({ at }) => at > Date.now() - EVENTS_KEPT_MS)
      .sort((a, b) => b.at - a.at);
    return await Promise.all(
      events.map(async (event) => {
        const maybeDecider = await documentOf(ctx.db, Option.fromUndefinedOr(event.decidedBySessionId));
        const maybeDeciding = await documentOf(
          ctx.db,
          Option.flatMapNullishOr(maybeDecider, (decider) => decider.deviceId),
        );
        return {
          ...Struct.pick(event, ["at", "event", "outcome", "ipAddress", "location"]),
          ...optionalField(
            "programs",
            Option.map(Option.fromUndefinedOr(event.callers), (callers) => callers.map((caller) => executableCaller(caller).programs)),
          ),
          ...optionalField(
            "approvedBy",
            Option.map(maybeDeciding, (deciding) => ({ deviceId: deciding._id, ...optionalField("name", shownNameOf(deciding)) })),
          ),
        };
      }),
    );
  },
});

/** Changes the device's nickname and leaves its trust as it is; a blank one goes back to the name it reports. */
export const rename = mutation({
  args: { sessionToken: v.string(), deviceId: v.string(), name: v.string() },
  returns: v.null(),
  handler: async (ctx, { sessionToken, deviceId, name }) => {
    const device = await ownDevice(ctx.db, { sessionToken, deviceId });
    await changeNickname(ctx.db, device, typedNickname(name));
  },
});

/** The device a caller manages: its own, or another of the account's, which first requires the role on the caller's device. */
async function managedDevice(db: DatabaseWriter, { sessionToken, deviceId }: { readonly sessionToken: string; readonly deviceId: string }) {
  const session = Option.getOrThrowWith(await liveSession(db, sessionToken), notSignedIn);
  const isSelf = Option.exists(Option.fromUndefinedOr(session.deviceId), (own) => own === deviceId);
  if (!isSelf) await requireSessionAdmin(db, session);
  const device = await deviceOf(db, { accountId: session.accountId, deviceId });
  if (!isSelf) await extendLiveSession(db, session);
  return device;
}

/** Signs out this device or, for a session admin, another device on the same account. */
export const signOut = mutation({
  args: { sessionToken: v.string(), deviceId: v.string() },
  returns: v.object({ sessionsEnded: v.number() }),
  handler: async (ctx, args) => {
    const device = await managedDevice(ctx.db, args);
    return { sessionsEnded: await signOutDevice(ctx.db, device._id, Option.some(ctx.scheduler)) };
  },
});

export const turnOffSessionAdmin = mutation({
  args: { sessionToken: v.string(), deviceId: v.string() },
  returns: v.null(),
  handler: async (ctx, args) => {
    const device = await managedDevice(ctx.db, args);
    await turnOffApproval(ctx.db, device._id);
    await ctx.db.patch(device._id, { sessionAdmin: false });
  },
});

export const forget = mutation({
  args: { sessionToken: v.string(), deviceId: v.string() },
  returns: v.null(),
  handler: async (ctx, args) => {
    const session = Option.getOrThrowWith(await liveSession(ctx.db, args.sessionToken), notSignedIn);
    if (Option.exists(Option.fromUndefinedOr(session.deviceId), (own) => own === args.deviceId))
      throw new ConvexError("Sign out of this device to end its own session.");
    await forgetDevice(ctx.db, await managedDevice(ctx.db, args), Option.some(ctx.scheduler));
  },
});

export const sessionAdminSubject = internalQuery({
  args: { sessionToken: v.string() },
  returns: v.id("linkedDevices"),
  handler: async (ctx, { sessionToken }) => {
    const session = Option.getOrThrowWith(await liveSession(ctx.db, sessionToken), notSignedIn);
    const maybeDevice = Option.filter(await deviceOfSession(ctx.db, session), isRecognisable);
    return Option.getOrThrowWith(maybeDevice, () => new ConvexError(NO_LINKED_DEVICE))._id;
  },
});

export const sessionAdminChallenge = action({
  args: { sessionToken: v.string() },
  returns: v.object({ options: v.any() }),
  handler: async (ctx, { sessionToken }): Promise<{ options: unknown }> => {
    const deviceId: Id<"linkedDevices"> = await ctx.runQuery(internal.linkedDevices.sessionAdminSubject, { sessionToken });
    return await challengeFor(ctx, { sessionToken, change: { purpose: "enableSessionAdmin", deviceId } });
  },
});

export const turnOnSessionAdmin = action({
  args: { sessionToken: v.string(), challenge: v.string(), response: v.any(), expoPushToken: v.optional(v.string()) },
  returns: v.null(),
  handler: async (ctx, { sessionToken, challenge, response, ...push }) => {
    const deviceId: Id<"linkedDevices"> = await ctx.runQuery(internal.linkedDevices.sessionAdminSubject, { sessionToken });
    const { passkeyId } = await authorize(ctx, { sessionToken, change: { purpose: "enableSessionAdmin", deviceId }, challenge, response });
    await ctx.runMutation(internal.linkedDevices.grantSessionAdmin, { sessionToken, deviceId, passkeyId, ...push });
  },
});

export const grantSessionAdmin = internalMutation({
  args: { sessionToken: v.string(), deviceId: v.id("linkedDevices"), passkeyId: v.id("passkeys"), expoPushToken: v.optional(v.string()) },
  returns: v.null(),
  handler: async (ctx, { sessionToken, deviceId, passkeyId, ...push }) => {
    const session = Option.getOrThrowWith(await liveSession(ctx.db, sessionToken), notSignedIn);
    const maybeDevice = Option.filter(await deviceOfSession(ctx.db, session), (device) => device._id === deviceId && isRecognisable(device));
    const isPasskeyOfAccount = Option.exists(Option.fromNullOr(await ctx.db.get(passkeyId)), (passkey) => passkey.accountId === session.accountId);
    if (Option.isNone(maybeDevice) || !isPasskeyOfAccount) throw new ConvexError("This passkey prompt expired. Try again.");
    const maybeToken = Option.fromUndefinedOr(push.expoPushToken);
    if (Option.isSome(maybeToken)) {
      // A blank label registers the phone as "Phone".
      const label = Option.getOrElse(shownNameOf(maybeDevice.value), () => "");
      await registerApproval(ctx.db, { session, expoPushToken: maybeToken.value, label });
    }
    await ctx.db.patch(deviceId, { sessionAdmin: true });
    await ctx.db.patch(passkeyId, { lastUsedAt: Date.now() });
    await extendLiveSession(ctx.db, session, { maybeScheduler: Option.some(ctx.scheduler), maybeSessionToken: Option.some(sessionToken) });
  },
});

// Keep these function names for older clients so they see an update instruction.
export const turnOffRemoteApproval = mutation({
  args: { sessionToken: v.string(), deviceId: v.string() },
  returns: v.null(),
  handler: () => {
    throw new ConvexError(UPDATE_FOR_SESSIONS);
  },
});

export const turnOnRemoteApproval = mutation({
  args: { sessionToken: v.string(), expoPushToken: v.string() },
  returns: v.null(),
  handler: () => {
    throw new ConvexError(UPDATE_FOR_SESSIONS);
  },
});

/** Trusts the computer under `nickname`, as ticking "Trust this machine" on a sign-in request does. */
export const trust = mutation({
  args: { sessionToken: v.string(), deviceId: v.string(), nickname: v.string() },
  returns: v.null(),
  handler: async (ctx, { sessionToken, deviceId, nickname }) => {
    const device = await ownDevice(ctx.db, { sessionToken, deviceId });
    if (Option.isNone(Option.fromUndefinedOr(device.publicKey))) throw new ConvexError(NOT_A_COMPUTER);
    await changeNickname(ctx.db, { ...device, trusted: true }, typedNickname(nickname));
  },
});

/** Stops trusting the computer; it keeps its nickname, and its next sign-in request shows ⚠ untrusted. */
export const untrust = mutation({
  args: { sessionToken: v.string(), deviceId: v.string() },
  returns: v.null(),
  handler: async (ctx, { sessionToken, deviceId }) => {
    const device = await ownDevice(ctx.db, { sessionToken, deviceId });
    await ctx.db.patch(device._id, { trusted: false });
  },
});

/** What a check-in says the device is: a computer by its key, whose proof the action checked, or a phone or browser by its secret. */
const identity = v.union(
  v.object({ kind: v.literal("computer"), publicKey: v.string(), keyStorage: v.string(), osName: v.string() }),
  v.object({
    kind: v.union(v.literal("phone"), v.literal("browser")),
    secretHash: v.string(),
    osName: v.string(),
    expoPushToken: v.optional(v.string()),
    running: v.optional(runningVersion),
  }),
);
type Identity = Infer<typeof identity>;
const outcome = v.union(v.object({ status: v.literal("recorded") }), v.object({ status: v.literal("refused"), reason: v.string() }));
type Outcome = Infer<typeof outcome>;

const NO_LIVE_SESSION = { status: "refused", reason: NOT_SIGNED_IN } as const;
const ANOTHER_DEVICE = { status: "refused", reason: "that session belongs to another device" } as const;

/** A device secret: at least 32 bytes in base64url. */
const DEVICE_SECRET = /^[A-Za-z0-9_-]{43,128}$/;
const trimmedName = (name: string) => name.trim().slice(0, 80);

type RunningVersion = Infer<typeof runningVersion>;
type RunningApp = Required<Pick<RunningVersion, "app">>["app"];

const boundedApp = (app: RunningApp): RunningApp => ({
  runtime: trimmedName(app.runtime),
  ...optionalField("channel", Option.map(Option.fromUndefinedOr(app.channel), trimmedName)),
  ...optionalField(
    "update",
    Option.map(Option.fromUndefinedOr(app.update), ({ id, publishedAt }) => ({ id: trimmedName(id), publishedAt })),
  ),
  ...optionalField("updateCheck", Option.map(Option.fromUndefinedOr(app.updateCheck), trimmedName)),
});

/** What a device says it runs, each name cut to the length `trimmedName` allows. */
const boundedRunning = (running: RunningVersion): RunningVersion => ({
  release: trimmedName(running.release),
  ...optionalField("app", Option.map(Option.fromUndefinedOr(running.app), boundedApp)),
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
  handler: async (ctx, { sessionToken, deviceSecret, kind, osName, ...said }): Promise<Outcome> => {
    if (!DEVICE_SECRET.test(deviceSecret)) return { status: "refused", reason: "deviceSecret must be at least 32 random bytes, base64url" };
    return await checkInFrom(ctx, {
      sessionToken,
      maybeIpAddress: Option.fromUndefinedOr(said.ipAddress),
      device: {
        kind,
        secretHash: await sha256Hex(deviceSecret),
        osName: trimmedName(osName),
        ...Struct.pick(said, ["expoPushToken"]),
        ...optionalField("running", Option.map(Option.fromUndefinedOr(said.running), boundedRunning)),
      },
    });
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
  handler: async (ctx, { sessionToken, machine, signedAt, signature, ...said }): Promise<Outcome> => {
    if (Math.abs(Date.now() - signedAt) > OPEN_SIGNATURE_WINDOW_MS)
      return { status: "refused", reason: "the machine's clock is more than 5 minutes from Jive's" };
    const message = checkInMessage({ ...machine, signedAt, sessionTokenHash: await sha256Hex(sessionToken) });
    if (!(await verifyMachineSignature({ publicKey: machine.publicKey, message, signature }))) {
      return { status: "refused", reason: "the check-in was not signed by the machine key it names" };
    }
    return await checkInFrom(ctx, {
      sessionToken,
      maybeIpAddress: Option.fromUndefinedOr(said.ipAddress),
      device: {
        kind: "computer",
        publicKey: machine.publicKey,
        keyStorage: machine.keyStorage.slice(0, 40),
        osName: trimmedName(machine.osName),
      },
    });
  },
});

const lastSeen = v.object({ ipAddress: v.optional(v.string()), location: v.optional(coarseLocation) });

/** Records a check-in with the address it came from and its place, looked up only for a live session and an address not placed yet. */
async function checkInFrom(
  ctx: Pick<ActionCtx, "runQuery" | "runMutation">,
  input: {
    readonly sessionToken: string;
    readonly maybeIpAddress: Option.Option<string>;
    readonly device: Identity;
  },
): Promise<Outcome> {
  const { sessionToken, maybeIpAddress, device } = input;
  const maybeLast = Option.fromNullOr(await ctx.runQuery(internal.linkedDevices.lastSeenBySession, { sessionToken }));
  if (Option.isNone(maybeLast)) return NO_LIVE_SESSION;
  const last = maybeLast.value;
  const placeOf = async (ipAddress: string) => {
    const isLastAddress = Option.contains(Option.fromUndefinedOr(last.ipAddress), ipAddress);
    const maybeKnown = isLastAddress ? Option.fromUndefinedOr(last.location) : Option.none();
    return Option.isSome(maybeKnown) ? maybeKnown : await placeOfAddress(ipAddress);
  };
  const maybeLocation = Option.isNone(maybeIpAddress) ? Option.none() : await placeOf(maybeIpAddress.value);
  return await ctx.runMutation(internal.linkedDevices.checkIn, {
    sessionToken,
    device,
    ...optionalField("ipAddress", maybeIpAddress),
    ...optionalField("location", maybeLocation),
  });
}

export const lastSeenBySession = internalQuery({
  args: { sessionToken: v.string() },
  returns: v.union(v.null(), lastSeen),
  handler: async (ctx, { sessionToken }) => {
    const maybeSession = await liveSession(ctx.db, sessionToken);
    if (Option.isNone(maybeSession)) return;
    const maybeDevice = await documentOf(ctx.db, Option.fromUndefinedOr(maybeSession.value.deviceId));
    return {
      ...optionalField(
        "ipAddress",
        Option.flatMapNullishOr(maybeDevice, (device) => device.lastIpAddress),
      ),
      ...optionalField(
        "location",
        Option.flatMapNullishOr(maybeDevice, (device) => device.lastLocation),
      ),
    };
  },
});

/** Whether the row is the device that reports itself, by the key or secret it proves. */
const isReportedAs = (known: Doc<"linkedDevices">, device: Identity): boolean =>
  device.kind === "computer"
    ? Option.contains(Option.fromUndefinedOr(known.publicKey), device.publicKey)
    : Option.contains(Option.fromUndefinedOr(known.secretHash), device.secretHash);

/**
 * Records what a device reported on the session's device. A session whose device nothing identifies yet becomes the
 * reported one, joining the device the account already knows by that key or secret. A session whose device is identified
 * stays with it: the same key or secret updates it, and another is refused, so a copied token can't move to, rename or
 * hide in another device. A successful check-in renews its live session.
 */
export const checkIn = internalMutation({
  args: { sessionToken: v.string(), device: identity, ...lastSeen.fields },
  returns: outcome,
  handler: async (ctx, { sessionToken, device, ...from }): Promise<Outcome> => {
    const maybeSession = await liveSession(ctx.db, sessionToken);
    if (Option.isNone(maybeSession)) return NO_LIVE_SESSION;
    const session = maybeSession.value;
    const { accountId } = session;
    const now = Date.now();
    const maybeCurrent = await documentOf(ctx.db, Option.fromUndefinedOr(session.deviceId));
    if (Option.exists(maybeCurrent, (current) => isRecognisable(current) && !isReportedAs(current, device))) return ANOTHER_DEVICE;
    const maybeKnown =
      device.kind === "computer"
        ? await computerWithKey(ctx.db, { accountId, publicKey: device.publicKey })
        : await deviceHoldingSecret(ctx.db, { accountId, secretHash: device.secretHash });
    // The unnamed row the session had, when the device turns out to be one the account already knows.
    const maybeJoining = Option.filter(Option.all({ from: maybeCurrent, into: maybeKnown }), ({ from, into }) => from._id !== into._id);
    // A session of this device that was not known to be when it was signed out ends now, as it would have then.
    const maybeSignedOut = Option.filter(maybeKnown, (known) => !isOnDevice(session, known._id) && signedOutSince(known, session.createdAt));
    if (Option.isSome(maybeSignedOut)) {
      await ctx.db.patch(session._id, { deviceId: maybeSignedOut.value._id, revokedAt: now });
      await enqueueAccountSessionRevoke(syncCtxOf(ctx), { accountId: session.accountId, sessionId: session._id, revokedAt: now });
      if (Option.isSome(maybeJoining)) await joinDevices(ctx.db, maybeJoining.value, Option.some(ctx.scheduler));
      return NO_LIVE_SESSION;
    }
    const maybeRow = Option.orElse(maybeKnown, () => maybeCurrent);
    const deviceId = Option.isSome(maybeRow)
      ? maybeRow.value._id
      : await insertDevice(ctx.db, { accountId, kind: device.kind, trusted: false, firstSeenAt: session.createdAt, lastSignedInAt: session.createdAt });
    if (Option.isSome(maybeJoining)) await joinDevices(ctx.db, maybeJoining.value, Option.some(ctx.scheduler));
    if (!isOnDevice(session, deviceId)) await ctx.db.patch(session._id, { deviceId });
    await recordCheckIn(ctx.db, { deviceId, device, from, now });
    await placeSignIn(ctx.db, session._id, from);
    if (device.kind === "phone") {
      const maybeToken = Option.fromUndefinedOr(device.expoPushToken);
      if (Option.isSome(maybeToken)) await takeApproval(ctx.db, { accountId, deviceId, expoPushToken: maybeToken.value });
    }
    await extendLiveSession(ctx.db, session, { maybeScheduler: Option.some(ctx.scheduler), maybeSessionToken: Option.some(sessionToken) });
    return { status: "recorded" };
  },
});

/** Writes what a check-in said on the device's row. The address and place are this check-in's: one that has none leaves none from before. */
async function recordCheckIn(
  db: DatabaseWriter,
  input: {
    readonly deviceId: Id<"linkedDevices">;
    readonly device: Identity;
    readonly from: Infer<typeof lastSeen>;
    readonly now: number;
  },
): Promise<void> {
  const { deviceId, device, from, now } = input;
  // Read again, since joining another row to it may have changed it in this transaction.
  const row = Option.getOrThrow(Option.fromNullOr(await db.get(deviceId)));
  await db.replace(deviceId, {
    ...Struct.omit(row, ["lastIpAddress", "lastLocation"]),
    ...(device.kind === "computer"
      ? { publicKey: device.publicKey, keyStorage: device.keyStorage }
      : { secretHash: device.secretHash, ...Struct.pick(device, ["running"]) }),
    kind: device.kind,
    ...(device.osName === "" ? {} : { osName: device.osName }),
    lastCheckInAt: now,
    ...optionalField("lastIpAddress", Option.fromUndefinedOr(from.ipAddress)),
    ...optionalField("lastLocation", Option.fromUndefinedOr(from.location)),
  });
}

/** Gives the session's sign-in in the history the address of its first check-in, since a passkey's sign-in sees none. */
async function placeSignIn(db: DatabaseWriter, sessionId: Id<"sessions">, from: Infer<typeof lastSeen>): Promise<void> {
  const maybeSignedIn = Option.fromNullOr(
    await db
      .query("deviceEvents")
      .withIndex("by_session", (q) => q.eq("sessionId", sessionId))
      .first(),
  );
  const maybeUnplaced = Option.filter(maybeSignedIn, (entry) => Option.isNone(Option.fromUndefinedOr(entry.ipAddress)));
  if (Option.isSome(maybeUnplaced) && Option.isSome(Option.fromUndefinedOr(from.ipAddress))) await db.patch(maybeUnplaced.value._id, from);
}

/**
 * A phone that turned on approval before it had a row of its own: its registration, which only it knows the push token
 * of, joins its row. A registration of another account, or one `isHeldByAnother` device, is left alone; no session moves with it,
 * and the row it leaves goes only when nothing else is in it.
 */
async function takeApproval(
  db: DatabaseWriter,
  input: { readonly accountId: Id<"accounts">; readonly deviceId: Id<"linkedDevices">; readonly expoPushToken: string },
): Promise<void> {
  const maybeApproval = await registrationWithToken(db, input.expoPushToken);
  if (Option.isNone(maybeApproval) || maybeApproval.value.accountId !== input.accountId) return;
  const approval = maybeApproval.value;
  const maybeHolderId = Option.fromUndefinedOr(approval.deviceId);
  if (Option.contains(maybeHolderId, input.deviceId)) return;
  if (await isHeldByAnother(db, { approval, maybeDeviceId: Option.some(input.deviceId) })) return;
  const maybeBefore = await documentOf(db, maybeHolderId);
  const wasAdmin = (before: Doc<"linkedDevices">) =>
    !Option.contains(Option.fromUndefinedOr(before.sessionAdmin), false) && !signedOutSince(before, approval.createdAt);
  const isLegacyAdmin = Option.isNone(maybeHolderId) || Option.exists(maybeBefore, wasAdmin);
  await db.patch(approval._id, { deviceId: input.deviceId });
  if (isLegacyAdmin) await db.patch(input.deviceId, { sessionAdmin: true });
  if (Option.isNone(maybeBefore)) return;
  const before = maybeBefore.value;
  await db.patch(before._id, { sessionAdmin: false });
  const maybeSession = Option.fromNullOr(
    await db
      .query("sessions")
      .withIndex("by_device_and_expiry", (q) => q.eq("deviceId", before._id))
      .first(),
  );
  if (Option.isNone(maybeSession)) await db.delete(before._id);
}

const encodeNoDevice = Schema.encodeSync(Schema.Tuple([Schema.Literal("deviceId"), Schema.OptionFromUndefinedOr(Schema.Never)]));
const encodeNoSessionAdmin = Schema.encodeSync(Schema.Tuple([Schema.Literal("sessionAdmin"), Schema.OptionFromUndefinedOr(Schema.Never)]));

/**
 * Run by every deploy: gives each live session and phone approval registered before 0.26.0 a device of its own, with only
 * what is known of it, and moves each row of `machines` to `linkedDevices`. Running it again changes nothing.
 */
export const backfill = internalMutation({
  args: {},
  returns: v.object({ sessions: v.number(), machines: v.number(), approvalDevices: v.number() }),
  handler: async (ctx) => {
    let sessionCount = 0;
    for (;;) {
      const sessions = await liveSessionsOnDevice(ctx.db, Option.none()).take(256);
      if (sessions.length === 0) break;
      for (const session of sessions) {
        const deviceId = await insertDevice(ctx.db, {
          accountId: session.accountId,
          kind: "unknown",
          trusted: false,
          firstSeenAt: session.createdAt,
          lastSignedInAt: session.createdAt,
        });
        // No passkey had ever been removed, so when the account had one when the session opened, that one opened it.
        const passkeys = await passkeysOf(ctx.db, session.accountId);
        const candidates = passkeys.filter(({ createdAt }) => createdAt <= session.createdAt);
        const maybeOnly = candidates.length === 1 ? Arr.head(candidates) : Option.none();
        await ctx.db.patch(session._id, {
          deviceId,
          ...optionalField(
            "passkeyId",
            Option.map(maybeOnly, ({ _id }) => _id),
          ),
        });
      }
      sessionCount += sessions.length;
    }
    let machineCount = 0;
    for (;;) {
      const machines = await ctx.db.query("machines").withIndex("by_creation_time").take(256);
      if (machines.length === 0) break;
      for (const machine of machines) {
        // A machine nobody named has its OS name in place of a nickname.
        const maybeNickname = Option.contains(Option.fromUndefinedOr(machine.osName), machine.name) ? Option.none() : Option.some(machine.name);
        const maybeKnown = await computerWithKey(ctx.db, { accountId: machine.accountId, publicKey: machine.publicKey });
        if (Option.isSome(maybeKnown)) {
          const known = maybeKnown.value;
          await ctx.db.patch(known._id, {
            trusted: known.trusted || machine.trusted,
            ...optionalField(
              "nickname",
              Option.orElse(Option.fromUndefinedOr(known.nickname), () => maybeNickname),
            ),
            firstSeenAt: Math.min(known.firstSeenAt, machine.firstApprovedAt),
          });
        } else {
          await insertDevice(ctx.db, {
            accountId: machine.accountId,
            kind: "computer",
            publicKey: machine.publicKey,
            keyStorage: machine.keyStorage,
            trusted: machine.trusted,
            firstSeenAt: machine.firstApprovedAt,
            lastSignedInAt: machine.lastApprovedAt,
            ...optionalField("nickname", maybeNickname),
            ...Struct.pick(machine, ["osName", "lastLocation"]),
          });
        }
        await ctx.db.delete(machine._id);
      }
      machineCount += machines.length;
    }
    let approvalCount = 0;
    for (;;) {
      const approvals = await ctx.db
        .query("approvalDevices")
        .withIndex("by_device", (q) => q.eq(...encodeNoDevice(["deviceId", Option.none()])))
        .take(256);
      if (approvals.length === 0) break;
      for (const approval of approvals) await giveApprovalDevice(ctx.db, approval);
      approvalCount += approvals.length;
    }
    return { sessions: sessionCount, machines: machineCount, approvalDevices: approvalCount };
  },
});

/** Gives a registration from before linked devices a phone of its own, which keeps the role its registration had. */
async function giveApprovalDevice(db: DatabaseWriter, approval: Doc<"approvalDevices">): Promise<void> {
  const deviceId = await insertDevice(db, {
    accountId: approval.accountId,
    kind: "phone",
    osName: approval.label,
    trusted: false,
    sessionAdmin: true,
    firstSeenAt: approval.createdAt,
  });
  await db.patch(approval._id, { deviceId });
}

/** Preserve the devices that already received remote approvals. Explicit off values survive later deploys. */
export const migrateSessionAdmins = internalMutation({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    // Older registrations had no link to a device. Keep their role on a placeholder until the phone checks in.
    for (;;) {
      const approvals = await ctx.db
        .query("approvalDevices")
        .withIndex("by_device", (q) => q.eq(...encodeNoDevice(["deviceId", Option.none()])))
        .take(256);
      if (approvals.length === 0) break;
      for (const approval of approvals) await giveApprovalDevice(ctx.db, approval);
    }
    for (;;) {
      const devices = await ctx.db
        .query("linkedDevices")
        .withIndex("by_session_admin", (q) => q.eq(...encodeNoSessionAdmin(["sessionAdmin", Option.none()])))
        .take(256);
      if (devices.length === 0) break;
      for (const device of devices) {
        const approvals = await ctx.db
          .query("approvalDevices")
          .withIndex("by_device", (q) => q.eq("deviceId", device._id))
          .take(64);
        await ctx.db.patch(device._id, {
          sessionAdmin: approvals.some((approval) => approval.accountId === device.accountId && !signedOutSince(device, approval.createdAt)),
        });
      }
    }
  },
});

export const migrateSessionAdminsOnDeploy = internalAction({
  args: { sourceCommitSha: v.string(), environment: v.string() },
  returns: v.null(),
  handler: async (ctx) => {
    await ctx.runMutation(internal.linkedDevices.migrateSessionAdmins, {});
  },
});

export const phoneCheckInsSummary = v.object({
  phones: v.number(),
  lastAt: v.optional(v.number()),
  /** Each version phones said they run, with how many run it and when the last of them checked in, the latest first; never which phone. */
  running: v.array(v.object({ running: runningVersion, phones: v.number(), lastAt: v.number() })),
});

/** How many phones one page of `phoneCheckIns` reads. Each row holds its crash reports, so a page stays far inside what one query may read. */
const PHONES_AT_ONCE = 512;

/** Where a page of phones starts, as `phoneCheckIns` passes it to `phoneCheckInsPage`: null for the first, and after the last. */
const encodePhonesCursor = Schema.encodeSync(Schema.Struct({ cursor: Schema.OptionFromNullOr(Schema.String) }));

const phoneCheckIn = v.object({ lastAt: v.number(), running: v.optional(runningVersion) });
const phoneCheckInsPageAnswer = v.object({ phones: v.array(phoneCheckIn), cursor: v.union(v.string(), v.null()) });

/** The phones of one page that checked in, each with when it last did and what it said it runs, and where the next page starts. */
export const phoneCheckInsPage = internalQuery({
  args: { cursor: v.union(v.string(), v.null()) },
  returns: phoneCheckInsPageAnswer,
  handler: async (ctx, start) => {
    const page = await ctx.db
      .query("linkedDevices")
      .withIndex("by_kind", (q) => q.eq("kind", "phone"))
      .paginate({ ...start, numItems: PHONES_AT_ONCE });
    const phones = Arr.getSomes(
      page.page.map((device) => Option.map(Option.fromUndefinedOr(device.lastCheckInAt), (lastAt) => ({ lastAt, ...Struct.pick(device, ["running"]) }))),
    );
    return { phones, ...encodePhonesCursor({ cursor: page.isDone ? Option.none() : Option.some(page.continueCursor) }) };
  },
});

/**
 * For checking that a release reached the phones, printed in a public repository's logs (`phone-check-ins.yml`): how
 * many phones checked in, when the last one did, and how many run each version, with nothing that names a phone. It
 * reads every phone, a page at a time, so the numbers are whole however many there are.
 */
export const phoneCheckIns = internalAction({
  args: {},
  returns: phoneCheckInsSummary,
  handler: async (ctx): Promise<Infer<typeof phoneCheckInsSummary>> => {
    const phones: Array<{ readonly lastAt: number; readonly maybeRunning: Option.Option<RunningVersion> }> = [];
    let maybeCursor: Option.Option<string> = Option.none();
    do {
      const page: Infer<typeof phoneCheckInsPageAnswer> = await ctx.runQuery(
        internal.linkedDevices.phoneCheckInsPage,
        encodePhonesCursor({ cursor: maybeCursor }),
      );
      for (const phone of page.phones) phones.push({ lastAt: phone.lastAt, maybeRunning: Option.fromUndefinedOr(phone.running) });
      maybeCursor = Option.fromNullOr(page.cursor);
    } while (Option.isSome(maybeCursor));
    const byVersion = new Map<string, { running: RunningVersion; phones: number; lastAt: number }>();
    for (const { lastAt, maybeRunning } of phones) {
      if (Option.isNone(maybeRunning)) continue;
      const running = maybeRunning.value;
      const key = versionKey(running);
      const counted = Option.match(Option.fromUndefinedOr(byVersion.get(key)), {
        onNone: () => ({ running, phones: 1, lastAt }),
        onSome: (seen) => ({ running, phones: seen.phones + 1, lastAt: Math.max(seen.lastAt, lastAt) }),
      });
      byVersion.set(key, counted);
    }
    return {
      phones: phones.length,
      // Folded rather than spread into Math.max, which takes only as many arguments as fit on the stack.
      ...(phones.length === 0 ? {} : { lastAt: phones.reduce((latest, { lastAt }) => Math.max(latest, lastAt), 0) }),
      running: [...byVersion.values()].sort((a, b) => b.lastAt - a.lastAt),
    };
  },
});

/** What tells one running version from another: every field it says, in one order. */
function versionKey(running: RunningVersion): string {
  const maybeApp = Option.fromUndefinedOr(running.app);
  const maybeUpdate = Option.flatMapNullishOr(maybeApp, (app) => app.update);
  return Schema.encodeSync(VersionKey)([
    running.release,
    Option.map(maybeApp, ({ runtime }) => runtime),
    Option.flatMapNullishOr(maybeApp, (app) => app.channel),
    Option.map(maybeUpdate, ({ id }) => id),
    Option.map(maybeUpdate, ({ publishedAt }) => publishedAt),
    Option.flatMapNullishOr(maybeApp, (app) => app.updateCheck),
  ]);
}
const MaybeText = Schema.OptionFromNullOr(Schema.String);
const VersionKey = Schema.fromJsonString(Schema.Tuple([Schema.String, MaybeText, MaybeText, MaybeText, Schema.OptionFromNullOr(Schema.Number), MaybeText]));

/** How many rows one step of `prune` reads of each table; it schedules the next step until it has read them all. */
const PRUNED_AT_ONCE = 200;

/** Where a page of devices starts, as Convex takes it and `prune` hands it on: null for the first. */
const Cursor = Schema.OptionFromNullOr(Schema.String);
const decodePage = Schema.decodeUnknownSync(Schema.Struct({ before: Schema.Number, cursor: Cursor }));
const encodePage = Schema.encodeSync(Schema.Struct({ before: Schema.Number, cursor: Cursor }));
const encodePagination = Schema.encodeSync(Schema.Struct({ numItems: Schema.Number, cursor: Cursor }));

/**
 * Run daily (`crons.ts`), each step paging with the first one's `before`, the bound its cursor belongs to: deletes history older than `EVENTS_KEPT_MS`, and devices unused for as long that nothing
 * recognises, nobody named and no approval is registered for.
 */
export const prune = internalMutation({
  args: { page: v.optional(v.object({ before: v.number(), cursor: v.union(v.null(), v.string()) })) },
  returns: v.null(),
  handler: async (ctx, args) => {
    const { before, cursor } = pipe(
      Option.fromUndefinedOr(args.page),
      Option.map(decodePage),
      Option.getOrElse(() => ({ before: Date.now() - EVENTS_KEPT_MS, cursor: Option.none() })),
    );
    const oldEvents = await ctx.db
      .query("deviceEvents")
      .withIndex("by_time", (q) => q.lt("at", before))
      .take(PRUNED_AT_ONCE);
    for (const event of oldEvents) await ctx.db.delete(event._id);
    const page = await ctx.db
      .query("linkedDevices")
      .withIndex("by_creation_time", (q) => q.lt("_creationTime", before))
      .paginate(encodePagination({ numItems: PRUNED_AT_ONCE, cursor }));
    if (oldEvents.length === PRUNED_AT_ONCE || !page.isDone) {
      // The last page is read again while only events are left; nothing on it is deleted twice.
      const next = encodePage({ before, cursor: page.isDone ? cursor : Option.some(page.continueCursor) });
      await ctx.scheduler.runAfter(0, internal.linkedDevices.prune, { page: next });
    }
    for (const device of page.page) {
      if (isRecognisable(device) || Option.isSome(Option.fromUndefinedOr(device.nickname))) continue;
      if (Option.exists(await lastUseOf(ctx.db, device), (at) => at >= before) || (await isSignedIn(ctx.db, device._id))) continue;
      if (
        Option.isSome(
          Option.fromNullOr(
            await ctx.db
              .query("approvalDevices")
              .withIndex("by_device", (q) => q.eq("deviceId", device._id))
              .first(),
          ),
        )
      )
        continue;
      if (
        Option.isSome(
          Option.fromNullOr(
            await ctx.db
              .query("deviceEvents")
              .withIndex("by_device", (q) => q.eq("deviceId", device._id))
              .first(),
          ),
        )
      )
        continue;
      await ctx.db.delete(device._id);
    }
  },
});
