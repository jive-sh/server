import { Array as Arr, Option, Struct } from "effect";
import type { Scheduler, WithoutSystemFields } from "convex/server";
import type { Doc, Id } from "../_generated/dataModel";
import type { DatabaseReader, DatabaseWriter } from "../_generated/server";
import { trimEveryOutcome } from "./deviceEvents";
import { documentOf } from "./documents";
import { optionalField } from "./optionalField";
import { SESSION_MS, isRevoked } from "./sessions";
import { enqueueAccountSessionRevoke } from "./sessionSync";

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

/** The computer a session is on, by the machine key it proved; none for another kind of device, another account's, and one signed out since. */
export async function linkedComputerOf(
  db: DatabaseReader,
  session: Doc<"sessions">,
): Promise<Option.Option<{ readonly id: Id<"linkedDevices">; readonly name: string; readonly publicKey: string }>> {
  const maybeComputer = Option.filter(
    await documentOf(db, Option.fromUndefinedOr(session.deviceId)),
    (device) => device.kind === "computer" && device.accountId === session.accountId && !signedOutSince(device, session.createdAt),
  );
  return Option.flatMap(maybeComputer, (computer) =>
    Option.map(
      Option.filter(Option.fromUndefinedOr(computer.publicKey), (publicKey) => publicKey !== ""),
      (publicKey) => ({ id: computer._id, name: Option.getOrElse(shownNameOf(computer), () => "Computer"), publicKey }),
    ),
  );
}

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

/** The sessions of the device that are live now. */
export async function liveSessionsOf(db: DatabaseReader, deviceId: Id<"linkedDevices">): Promise<ReadonlyArray<Doc<"sessions">>> {
  const unexpired = await db
    .query("sessions")
    .withIndex("by_device_and_expiry", (q) => q.eq("deviceId", deviceId).gt("expiresAt", Date.now()))
    .collect();
  return unexpired.filter((session) => !isRevoked(session));
}

/** The latest of the times that are known; none when none is. */
function latestOf(times: ReadonlyArray<Option.Option<number>>): Option.Option<number> {
  const known = Arr.getSomes(times);
  return known.length === 0 ? Option.none() : Option.some(Math.max(...known));
}

/**
 * When the device was last used: its last check-in, or the last use of any of its sessions, whichever is later. A use
 * moves a session's end to `SESSION_MS` after it (`extendedSession`), so the end says when it was.
 */
export async function lastUseOf(db: DatabaseReader, device: Device): Promise<Option.Option<number>> {
  const maybeLatest = Option.fromNullOr(
    await db
      .query("sessions")
      .withIndex("by_device_and_expiry", (q) => q.eq("deviceId", device._id))
      .order("desc")
      .first(),
  );
  return latestOf([Option.fromUndefinedOr(device.lastCheckInAt), Option.map(maybeLatest, ({ expiresAt }) => expiresAt - SESSION_MS)]);
}

/**
 * Ends every live session of the device and clears its session admin role, and returns how many sessions that ended. The
 * sessions are revoked one by one, so no call made with any of them after this transaction finds one.
 */
export async function signOutDevice(db: DatabaseWriter, deviceId: Id<"linkedDevices">, scheduler?: Scheduler): Promise<number> {
  const now = Date.now();
  const live = await liveSessionsOf(db, deviceId);
  for (const session of live) {
    await db.patch(session._id, { revokedAt: now });
    await enqueueAccountSessionRevoke({ db, ...(scheduler !== undefined ? { scheduler } : {}) }, { accountId: session.accountId, sessionId: session._id, revokedAt: now });
  }
  await turnOffApproval(db, deviceId);
  await db.patch(deviceId, { signedOutAt: now, sessionAdmin: false });
  return live.length;
}

/** Delete the device's own records and clear its references in history owned by other devices. */
export async function forgetDevice(db: DatabaseWriter, device: Device, scheduler?: Scheduler): Promise<void> {
  const deviceId = device._id;
  const now = Date.now();
  for (const session of await liveSessionsOf(db, deviceId)) {
    await enqueueAccountSessionRevoke({ db, ...(scheduler !== undefined ? { scheduler } : {}) }, { accountId: session.accountId, sessionId: session._id, revokedAt: now });
  }
  await turnOffApproval(db, deviceId);
  const approvedForAnother = (request: Doc<"signInRequests">) =>
    Option.exists(Option.fromUndefinedOr(request.approvedAccountId), (accountId) => accountId !== device.accountId);
  const requests = new Map<Id<"signInRequests">, Doc<"signInRequests">>();
  for (const request of await db
    .query("signInRequests")
    .withIndex("by_previous_device", (q) => q.eq("previousDeviceId", deviceId))
    .collect()) {
    // A direct link may have been approved for another account. Keep that account's approval.
    if (approvedForAnother(request)) await db.replace(request._id, Struct.omit(request, ["previousDeviceId", "previousSignInAt"]));
    else requests.set(request._id, request);
  }
  for (const publicKey of Option.toArray(Option.fromUndefinedOr(device.publicKey))) {
    for (const request of await db
      .query("signInRequests")
      .withIndex("by_asking_machine", (q) => q.eq("forAccountId", device.accountId).eq("machine.publicKey", publicKey))
      .collect()) {
      if (!approvedForAnother(request)) requests.set(request._id, request);
    }
    for (const request of await db
      .query("signInRequests")
      .withIndex("by_approved_machine", (q) => q.eq("approvedAccountId", device.accountId).eq("machine.publicKey", publicKey))
      .collect())
      requests.set(request._id, request);
    for (const machine of await db
      .query("machines")
      .withIndex("by_account_and_public_key", (q) => q.eq("accountId", device.accountId).eq("publicKey", publicKey))
      .collect())
      await db.delete(machine._id);
  }
  for (const event of await db
    .query("deviceEvents")
    .withIndex("by_device", (q) => q.eq("deviceId", deviceId))
    .collect()) {
    for (const requestId of Option.toArray(Option.fromUndefinedOr(event.requestId))) {
      const maybeRequest = Option.filter(Option.fromNullOr(await db.get(requestId)), (request) => {
        const maybeAccountId = Option.orElse(Option.fromUndefinedOr(request.approvedAccountId), () => Option.fromUndefinedOr(request.forAccountId));
        return Option.contains(maybeAccountId, device.accountId);
      });
      if (Option.isSome(maybeRequest)) requests.set(maybeRequest.value._id, maybeRequest.value);
    }
    await db.delete(event._id);
  }
  for (const challenge of await db
    .query("webAuthnChallenges")
    .withIndex("by_device", (q) => q.eq("deviceId", deviceId))
    .collect()) {
    await db.delete(challenge._id);
  }
  for (const session of await db
    .query("sessions")
    .withIndex("by_device_and_expiry", (q) => q.eq("deviceId", deviceId))
    .collect()) {
    for (const request of await db
      .query("signInRequests")
      .withIndex("by_opening_session", (q) => q.eq("openedBySessionId", session._id))
      .collect()) {
      requests.set(request._id, request);
    }
    for (const challenge of await db
      .query("webAuthnChallenges")
      .withIndex("by_session", (q) => q.eq("sessionId", session._id))
      .collect()) {
      await db.delete(challenge._id);
    }
    for (const event of await db
      .query("deviceEvents")
      .withIndex("by_session", (q) => q.eq("sessionId", session._id))
      .collect()) {
      await db.delete(event._id);
    }
    for (const event of await db
      .query("deviceEvents")
      .withIndex("by_deciding_session", (q) => q.eq("decidedBySessionId", session._id))
      .collect()) {
      await db.replace(event._id, Struct.omit(event, ["decidedBySessionId"]));
    }
    await db.delete(session._id);
  }
  for (const request of requests.values()) {
    for (const challenge of await db
      .query("webAuthnChallenges")
      .withIndex("by_request", (q) => q.eq("requestId", request._id))
      .collect()) {
      await db.delete(challenge._id);
    }
    await db.delete(request._id);
  }
  await db.delete(deviceId);
}

/** Deletes the device's approval registrations, so no request is pushed to it. */
export async function turnOffApproval(db: DatabaseWriter, deviceId: Id<"linkedDevices">): Promise<void> {
  for (const approval of await db
    .query("approvalDevices")
    .withIndex("by_device", (q) => q.eq("deviceId", deviceId))
    .collect()) {
    await db.delete(approval._id);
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
  input: { readonly from: Device; readonly into: Device; readonly scheduler?: Scheduler },
): Promise<void> {
  const { from, into, scheduler } = input;
  if (from._id === into._id || from.accountId !== into.accountId || isRecognisable(from)) return;
  for (const session of await db
    .query("sessions")
    .withIndex("by_device_and_expiry", (q) => q.eq("deviceId", from._id))
    .collect()) {
    const ended = !isRevoked(session) && signedOutSince(into, session.createdAt);
    const revokedAt = Date.now();
    await db.patch(session._id, { deviceId: into._id, ...(ended ? { revokedAt } : {}) });
    if (ended) {
      await enqueueAccountSessionRevoke({ db, ...(scheduler !== undefined ? { scheduler } : {}) }, { accountId: session.accountId, sessionId: session._id, revokedAt });
    }
  }
  for (const event of await db
    .query("deviceEvents")
    .withIndex("by_device", (q) => q.eq("deviceId", from._id))
    .collect()) {
    await db.patch(event._id, { deviceId: into._id });
  }
  await trimEveryOutcome(db, { accountId: into.accountId, deviceId: into._id });
  const approvals = await db
    .query("approvalDevices")
    .withIndex("by_device", (q) => q.eq("deviceId", from._id))
    .collect();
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
