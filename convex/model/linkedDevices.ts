import { Array as Arr, Option, Struct } from "effect";
import type { Scheduler, WithoutSystemFields } from "convex/server";
import type { Doc, Id } from "../_generated/dataModel";
import type { DatabaseReader, DatabaseWriter } from "../_generated/server";
import { trimEveryOutcome } from "./deviceEvents";
import { documentOf, everyDocument } from "./documents";
import { optionalField } from "./optionalField";
import { SESSION_MS, deleteExactEndOf, devicesOf, exactEndOf, isRevoked, liveSessionsOnDevice } from "./sessions";
import { enqueueAccountSessionsRevoke, type SessionSyncMutationCtx } from "./sessionSync";

/**
 * The devices signed in to an account: one row per device, however many sessions it opens. A device is recognised again
 * by a key it proves (a computer's machine key) or a secret only it holds (a phone's app, a browser profile), each looked
 * up within the account. A sign-in that proves neither, as clients older than 0.26.0 do, makes a row of its own that a
 * later check-in or machine sign-in from the same device joins to the device it turns out to be.
 */

/** How recently a signed-in device was used for it to count as active now. */
export const ACTIVE_WITHIN_MS = 15 * 60 * 1000;

type Device = Doc<"linkedDevices">;

/** Whether a later sign-in can be recognised as this device. */
export const isRecognisable = (device: Device): boolean =>
  Option.isSome(Option.fromUndefinedOr(device.publicKey)) || Option.isSome(Option.fromUndefinedOr(device.secretHash));

/**
 * Whether a session named as a program's last one can say this device is the program's: only a computer nothing identifies,
 * which a token is all there is to know. A browser or a phone never holds a program's session, so naming one's token moves
 * nothing of it, and neither does naming a device not yet known to be a computer.
 */
export const isUnnamedComputer = (device: Device): boolean => device.kind === "computer" && !isRecognisable(device);

export const isSessionAdmin = (device: Device): boolean => Option.contains(Option.fromUndefinedOr(device.sessionAdmin), true);

/** The name the person gave it, or the one it reported; none when neither is known. */
export const shownNameOf = (device: Device): Option.Option<string> =>
  Option.orElse(Option.fromUndefinedOr(device.nickname), () => Option.fromUndefinedOr(device.osName));

/** Stores the device as given, under another nickname; for none it goes back to the name it reports. */
export const changeNickname = (db: DatabaseWriter, device: Device, maybeNickname: Option.Option<string>): Promise<void> =>
  db.replace(device._id, { ...Struct.omit(device, ["nickname"]), ...optionalField("nickname", maybeNickname) });

export async function insertDevice(db: DatabaseWriter, device: WithoutSystemFields<Device>): Promise<Id<"linkedDevices">> {
  return await db.insert("linkedDevices", { sessionAdmin: false, ...device });
}

export const computerWithKey = async (
  db: DatabaseReader,
  input: { readonly accountId: Id<"accounts">; readonly publicKey: string },
): Promise<Option.Option<Device>> =>
  Option.fromNullOr(
    await db
      .query("linkedDevices")
      .withIndex("by_account_and_public_key", (q) => q.eq("accountId", input.accountId).eq("publicKey", input.publicKey))
      .unique(),
  );

export const deviceHoldingSecret = async (
  db: DatabaseReader,
  input: { readonly accountId: Id<"accounts">; readonly secretHash: string },
): Promise<Option.Option<Device>> =>
  Option.fromNullOr(
    await db
      .query("linkedDevices")
      .withIndex("by_account_and_secret_hash", (q) => q.eq("accountId", input.accountId).eq("secretHash", input.secretHash))
      .unique(),
  );

/** Every computer of the account that has proved its key. */
export const computersOf = (db: DatabaseReader, accountId: Id<"accounts">): Promise<ReadonlyArray<Device>> =>
  everyDocument(
    db.query("linkedDevices").withIndex("by_account_and_public_key", (q) => q.eq("accountId", accountId).gte("publicKey", "")),
    "computers on this account",
  );

/** Every session admin of the account. */
export const sessionAdminsOf = (db: DatabaseReader, accountId: Id<"accounts">): Promise<ReadonlyArray<Device>> =>
  everyDocument(
    db.query("linkedDevices").withIndex("by_account_and_session_admin", (q) => q.eq("accountId", accountId).eq("sessionAdmin", true)),
    "session admins on this account",
  );

/** Every phone and browser of the account: the devices that hold a secret, which each of their check-ins writes. */
export const phonesAndBrowsersOf = (db: DatabaseReader, accountId: Id<"accounts">): Promise<ReadonlyArray<Device>> =>
  everyDocument(
    db.query("linkedDevices").withIndex("by_account_and_secret_hash", (q) => q.eq("accountId", accountId).gte("secretHash", "")),
    "phones and browsers on this account",
  );

/**
 * Every device of the account that is signed in, that a later sign-in can be recognised as, or that is a session admin,
 * given the account's live sessions. What is left out, a row of each sign-in that never checked in, isn't read.
 */
export async function lastingDevicesOf(
  db: DatabaseReader,
  input: { readonly accountId: Id<"accounts">; readonly live: ReadonlyArray<Doc<"sessions">> },
): Promise<ReadonlyArray<Device>> {
  const { accountId, live } = input;
  const found = [await computersOf(db, accountId), await phonesAndBrowsersOf(db, accountId), await sessionAdminsOf(db, accountId)].flat();
  const devices = new Map(found.map((device) => [device._id, device]));
  const others = await Promise.all(
    devicesOf(live)
      .filter((deviceId) => !devices.has(deviceId))
      .map((deviceId) => documentOf(db, Option.some(deviceId))),
  );
  for (const device of Arr.getSomes(others)) if (device.accountId === accountId) devices.set(device._id, device);
  return [...devices.values()];
}

/** The latest of the times that are known; none when none is. */
function latestOf(times: ReadonlyArray<Option.Option<number>>): Option.Option<number> {
  const known = Arr.getSomes(times);
  return known.length === 0 ? Option.none() : Option.some(Math.max(...known));
}

/**
 * When the device was last used: its last check-in, or the last use of any of its sessions, whichever is later. A use
 * moves a session's end to `SESSION_MS` after it (`extendedSession`), so its exact end (`exactEndOf`) says when it was.
 */
export async function lastUseOf(db: DatabaseReader, device: Device): Promise<Option.Option<number>> {
  const maybeLatest = Option.fromNullOr(
    await db
      .query("sessions")
      .withIndex("by_device_and_expiry", (q) => q.eq("deviceId", device._id))
      .order("desc")
      .first(),
  );
  const maybeLastUse = Option.isSome(maybeLatest) ? Option.some((await exactEndOf(db, maybeLatest.value)) - SESSION_MS) : Option.none<number>();
  return latestOf([Option.fromUndefinedOr(device.lastCheckInAt), maybeLastUse]);
}

/**
 * Revokes every live session of the device, 256 read at a time, and answers them. Each leaves the range as it is revoked,
 * so the next read starts at the next live one.
 */
async function revokeLiveSessionsOnDevice(db: DatabaseWriter, deviceId: Id<"linkedDevices">, revokedAt: number): Promise<ReadonlyArray<Doc<"sessions">>> {
  const revoked: Array<Doc<"sessions">> = [];
  for (;;) {
    const live = await liveSessionsOnDevice(db, Option.some(deviceId)).take(256);
    if (live.length === 0) break;
    for (const session of live) {
      await db.patch(session._id, { revokedAt });
      revoked.push(session);
    }
  }
  return revoked;
}

/**
 * Tells every organization of each session's account that these sessions ended, once all of them are revoked: one
 * `enqueueAccountSessionsRevoke` an account, which refuses the whole transaction when it can't tell them all.
 */
async function tellOrganizationsOfEnd(syncCtx: SessionSyncMutationCtx, ended: ReadonlyArray<Doc<"sessions">>, revokedAt: number): Promise<void> {
  const byAccount = new Map<Id<"accounts">, Array<Id<"sessions">>>();
  for (const session of ended) {
    const maybeIds = Option.fromUndefinedOr(byAccount.get(session.accountId));
    if (Option.isSome(maybeIds)) maybeIds.value.push(session._id);
    else byAccount.set(session.accountId, [session._id]);
  }
  for (const [accountId, sessionIds] of byAccount) await enqueueAccountSessionsRevoke(syncCtx, { accountId, sessionIds, revokedAt });
}

/**
 * Ends every live session of the device and clears its session admin role, and returns how many sessions that ended. The
 * sessions are revoked one by one, so no call made with any of them after this transaction finds one, and then every
 * organization of their account is told. One transaction holds about 4,000 of them (4,096 reads, one for each it
 * revokes), and at most 8,000 messages to organizations (`enqueueAccountSessionsRevoke`). Beyond either the whole call is
 * refused, so it ends none and never answers as if it had.
 */
export async function signOutDevice(
  db: DatabaseWriter,
  deviceId: Id<"linkedDevices">,
  maybeScheduler: Option.Option<Scheduler> = Option.none(),
): Promise<number> {
  const now = Date.now();
  const ended = await revokeLiveSessionsOnDevice(db, deviceId, now);
  await tellOrganizationsOfEnd({ db, maybeScheduler }, ended, now);
  await turnOffApproval(db, deviceId);
  await db.patch(deviceId, { signedOutAt: now, sessionAdmin: false });
  return ended.length;
}

/** Delete the device's own records and clear its references in history owned by other devices. */
export async function forgetDevice(db: DatabaseWriter, device: Device, maybeScheduler: Option.Option<Scheduler> = Option.none()): Promise<void> {
  const deviceId = device._id;
  const now = Date.now();
  await tellOrganizationsOfEnd({ db, maybeScheduler }, await revokeLiveSessionsOnDevice(db, deviceId, now), now);
  await turnOffApproval(db, deviceId);
  const approvedForAnother = (request: Doc<"signInRequests">) =>
    Option.exists(Option.fromUndefinedOr(request.approvedAccountId), (accountId) => accountId !== device.accountId);
  const requests = new Map<Id<"signInRequests">, Doc<"signInRequests">>();
  const naming = await everyDocument(
    db.query("signInRequests").withIndex("by_previous_device", (q) => q.eq("previousDeviceId", deviceId)),
    "sign-in requests from this device",
  );
  for (const request of naming) {
    // A direct link may have been approved for another account. Keep that account's approval.
    if (approvedForAnother(request)) await db.replace(request._id, Struct.omit(request, ["previousDeviceId", "previousSignInAt"]));
    else requests.set(request._id, request);
  }
  for (const publicKey of Option.toArray(Option.fromUndefinedOr(device.publicKey))) {
    const asking = await everyDocument(
      db.query("signInRequests").withIndex("by_asking_machine", (q) => q.eq("forAccountId", device.accountId).eq("machine.publicKey", publicKey)),
      "sign-in requests from this computer",
    );
    for (const request of asking) if (!approvedForAnother(request)) requests.set(request._id, request);
    const approved = await everyDocument(
      db.query("signInRequests").withIndex("by_approved_machine", (q) => q.eq("approvedAccountId", device.accountId).eq("machine.publicKey", publicKey)),
      "approved sign-in requests from this computer",
    );
    for (const request of approved) requests.set(request._id, request);
    for (;;) {
      const machines = await db
        .query("machines")
        .withIndex("by_account_and_public_key", (q) => q.eq("accountId", device.accountId).eq("publicKey", publicKey))
        .take(256);
      if (machines.length === 0) break;
      for (const machine of machines) await db.delete(machine._id);
    }
  }
  for (;;) {
    const events = await db
      .query("deviceEvents")
      .withIndex("by_device", (q) => q.eq("deviceId", deviceId))
      .take(256);
    if (events.length === 0) break;
    for (const event of events) {
      for (const requestId of Option.toArray(Option.fromUndefinedOr(event.requestId))) {
        const maybeRequest = Option.filter(Option.fromNullOr(await db.get(requestId)), (request) => {
          const maybeAccountId = Option.orElse(Option.fromUndefinedOr(request.approvedAccountId), () => Option.fromUndefinedOr(request.forAccountId));
          return Option.contains(maybeAccountId, device.accountId);
        });
        if (Option.isSome(maybeRequest)) requests.set(maybeRequest.value._id, maybeRequest.value);
      }
      await db.delete(event._id);
    }
  }
  for (;;) {
    const challenges = await db
      .query("webAuthnChallenges")
      .withIndex("by_device", (q) => q.eq("deviceId", deviceId))
      .take(256);
    if (challenges.length === 0) break;
    for (const challenge of challenges) await db.delete(challenge._id);
  }
  for (;;) {
    const sessions = await db
      .query("sessions")
      .withIndex("by_device_and_expiry", (q) => q.eq("deviceId", deviceId))
      .take(256);
    if (sessions.length === 0) break;
    for (const session of sessions) {
      const opened = await everyDocument(
        db.query("signInRequests").withIndex("by_opening_session", (q) => q.eq("openedBySessionId", session._id)),
        "phone links opened by one session of this device",
      );
      for (const request of opened) requests.set(request._id, request);
      for (;;) {
        const challenges = await db
          .query("webAuthnChallenges")
          .withIndex("by_session", (q) => q.eq("sessionId", session._id))
          .take(256);
        if (challenges.length === 0) break;
        for (const challenge of challenges) await db.delete(challenge._id);
      }
      for (;;) {
        const events = await db
          .query("deviceEvents")
          .withIndex("by_session", (q) => q.eq("sessionId", session._id))
          .take(256);
        if (events.length === 0) break;
        for (const event of events) await db.delete(event._id);
      }
      for (;;) {
        const events = await db
          .query("deviceEvents")
          .withIndex("by_deciding_session", (q) => q.eq("decidedBySessionId", session._id))
          .take(256);
        if (events.length === 0) break;
        for (const event of events) await db.replace(event._id, Struct.omit(event, ["decidedBySessionId"]));
      }
      await deleteExactEndOf(db, session._id);
      await db.delete(session._id);
    }
  }
  for (const request of requests.values()) {
    for (;;) {
      const challenges = await db
        .query("webAuthnChallenges")
        .withIndex("by_request", (q) => q.eq("requestId", request._id))
        .take(256);
      if (challenges.length === 0) break;
      for (const challenge of challenges) await db.delete(challenge._id);
    }
    await db.delete(request._id);
  }
  await db.delete(deviceId);
}

/** Deletes the device's approval registrations, so no request is pushed to it. */
export async function turnOffApproval(db: DatabaseWriter, deviceId: Id<"linkedDevices">): Promise<void> {
  for (;;) {
    const approvals = await db
      .query("approvalDevices")
      .withIndex("by_device", (q) => q.eq("deviceId", deviceId))
      .take(256);
    if (approvals.length === 0) break;
    for (const approval of approvals) await db.delete(approval._id);
  }
}

/** Whether what happened at `at` on this device was undone by signing it out since. */
export const signedOutSince = (device: Device, at: number): boolean =>
  Option.exists(Option.fromUndefinedOr(device.signedOutAt), (signedOutAt) => signedOutAt >= at);

/**
 * Joins a row that turned out to be another device's: its sessions, history and approval registration move to that
 * device, and the row goes. Only a row of the same account that nothing identifies is ever joined, so no device's
 * sessions move under another's name. A session opened before the device was last signed out ends as it moves: that
 * sign-out would have ended it, had it been known to be the device's.
 */
export async function joinDevices(
  db: DatabaseWriter,
  input: { readonly from: Device; readonly into: Device },
  maybeScheduler: Option.Option<Scheduler> = Option.none(),
): Promise<void> {
  const { from, into } = input;
  if (from._id === into._id || from.accountId !== into.accountId || isRecognisable(from)) return;
  const revokedAt = Date.now();
  const ended: Array<Doc<"sessions">> = [];
  for (;;) {
    const sessions = await db
      .query("sessions")
      .withIndex("by_device_and_expiry", (q) => q.eq("deviceId", from._id))
      .take(256);
    if (sessions.length === 0) break;
    for (const session of sessions) {
      const ends = !isRevoked(session) && signedOutSince(into, session.createdAt);
      await db.patch(session._id, { deviceId: into._id, ...(ends ? { revokedAt } : {}) });
      if (ends) ended.push(session);
    }
  }
  await tellOrganizationsOfEnd({ db, maybeScheduler }, ended, revokedAt);
  for (;;) {
    const events = await db
      .query("deviceEvents")
      .withIndex("by_device", (q) => q.eq("deviceId", from._id))
      .take(256);
    if (events.length === 0) break;
    for (const event of events) {
      await db.patch(event._id, { deviceId: into._id });
    }
  }
  await trimEveryOutcome(db, { accountId: into.accountId, deviceId: into._id });
  const approvals = await everyDocument(
    db.query("approvalDevices").withIndex("by_device", (q) => q.eq("deviceId", from._id)),
    "approval registrations on this device",
  );
  // An unidentified legacy admin's registration moves only when a phone check-in presents its token.
  const keepLegacyApproval = isSessionAdmin(from) && approvals.length > 0;
  if (!keepLegacyApproval) {
    for (const approval of approvals) await db.patch(approval._id, { deviceId: into._id });
  }
  await db.patch(into._id, {
    firstSeenAt: Math.min(from.firstSeenAt, into.firstSeenAt),
    ...optionalField("lastSignedInAt", latestOf([Option.fromUndefinedOr(from.lastSignedInAt), Option.fromUndefinedOr(into.lastSignedInAt)])),
    ...optionalField("signedOutAt", latestOf([Option.fromUndefinedOr(from.signedOutAt), Option.fromUndefinedOr(into.signedOutAt)])),
    // What the device it becomes already says stands.
    ...Struct.pick(from, ["phoneLinkedAt", "nickname"]),
    ...Struct.pick(into, ["phoneLinkedAt", "nickname"]),
  });
  if (!keepLegacyApproval) await db.delete(from._id);
}
