import type { Doc, Id } from "../_generated/dataModel";
import type { DatabaseReader, DatabaseWriter } from "../_generated/server";
import { trimEveryOutcome } from "./deviceEvents";
import { SESSION_MS } from "./sessions";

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
export const isRecognisable = (device: Device): boolean => device.publicKey !== undefined || device.secretHash !== undefined;

/**
 * Whether a session named as a program's last one can say this device is the program's: only a computer nothing identifies,
 * which a token is all there is to know. A browser or a phone never holds a program's session, so naming one's token moves
 * nothing of it, and neither does naming a device not yet known to be a computer.
 */
export const isUnnamedComputer = (device: Device): boolean => device.kind === "computer" && !isRecognisable(device);

/** The name the person gave it, or the one it reported; undefined when nothing is known. */
export const nameOf = (device: Device): string | undefined => device.nickname ?? device.osName;

export async function insertDevice(db: DatabaseWriter, device: Omit<Device, "_id" | "_creationTime">): Promise<Id<"linkedDevices">> {
  return await db.insert("linkedDevices", { sessionAdmin: false, ...device });
}

export async function deviceWithKey(db: DatabaseReader, input: { readonly accountId: Id<"accounts">; readonly publicKey: string }): Promise<Device | null> {
  return await db.query("linkedDevices")
    .withIndex("by_account_and_public_key", (q) => q.eq("accountId", input.accountId).eq("publicKey", input.publicKey)).unique();
}

export async function deviceWithSecret(db: DatabaseReader, input: { readonly accountId: Id<"accounts">; readonly secretHash: string }): Promise<Device | null> {
  return await db.query("linkedDevices")
    .withIndex("by_account_and_secret_hash", (q) => q.eq("accountId", input.accountId).eq("secretHash", input.secretHash)).unique();
}

/** The sessions of the device that are live now. */
export async function liveSessionsOf(db: DatabaseReader, deviceId: Id<"linkedDevices">): Promise<ReadonlyArray<Doc<"sessions">>> {
  const unexpired = await db.query("sessions").withIndex("by_device_and_expiry", (q) => q.eq("deviceId", deviceId).gt("expiresAt", Date.now())).collect();
  return unexpired.filter((session) => session.revokedAt === undefined);
}

/**
 * When the device was last used: its last check-in, or the last use of any of its sessions, whichever is later. A use
 * moves a session's end to `SESSION_MS` after it (`resolveAndExtendSession`), so the end says when it was.
 */
export async function lastActiveOf(db: DatabaseReader, device: Device): Promise<number | undefined> {
  const latest = await db.query("sessions").withIndex("by_device_and_expiry", (q) => q.eq("deviceId", device._id)).order("desc").first();
  const uses = [device.lastCheckInAt, latest === null ? undefined : latest.expiresAt - SESSION_MS].filter((at) => at !== undefined);
  return uses.length === 0 ? undefined : Math.max(...uses);
}

/**
 * Ends every live session of the device and clears its session admin role, and returns how many sessions that ended. The
 * sessions are revoked one by one, so no call made with any of them after this transaction finds one.
 */
export async function signOutDevice(db: DatabaseWriter, deviceId: Id<"linkedDevices">): Promise<number> {
  const now = Date.now();
  const live = await liveSessionsOf(db, deviceId);
  for (const session of live) await db.patch(session._id, { revokedAt: now });
  await turnOffApproval(db, deviceId);
  await db.patch(deviceId, { signedOutAt: now, sessionAdmin: false });
  return live.length;
}

/** Delete the device's own records and clear its references in history owned by other devices. */
export async function forgetDevice(db: DatabaseWriter, device: Device): Promise<void> {
  const deviceId = device._id;
  await turnOffApproval(db, deviceId);
  const requests = new Map<Id<"signInRequests">, Doc<"signInRequests">>();
  for (const request of await db.query("signInRequests").withIndex("by_previous_device", (q) => q.eq("previousDeviceId", deviceId)).collect()) {
    // A direct link may have been approved for another account. Keep that account's approval.
    if (request.approvedAccountId !== undefined && request.approvedAccountId !== device.accountId) {
      await db.patch(request._id, { previousDeviceId: undefined, previousSignInAt: undefined });
    } else {
      requests.set(request._id, request);
    }
  }
  const publicKey = device.publicKey;
  if (publicKey !== undefined) {
    for (const request of await db.query("signInRequests").withIndex("by_asking_machine", (q) =>
      q.eq("forAccountId", device.accountId).eq("machine.publicKey", publicKey)).collect()) {
      if (request.approvedAccountId === undefined || request.approvedAccountId === device.accountId) requests.set(request._id, request);
    }
    for (const request of await db.query("signInRequests").withIndex("by_approved_machine", (q) =>
      q.eq("approvedAccountId", device.accountId).eq("machine.publicKey", publicKey)).collect()) requests.set(request._id, request);
    for (const machine of await db.query("machines").withIndex("by_account_and_public_key", (q) =>
      q.eq("accountId", device.accountId).eq("publicKey", publicKey)).collect()) await db.delete(machine._id);
  }
  for (const event of await db.query("deviceEvents").withIndex("by_device", (q) => q.eq("deviceId", deviceId)).collect()) {
    if (event.requestId !== undefined) {
      const request = await db.get(event.requestId);
      if (request !== null && (request.approvedAccountId ?? request.forAccountId) === device.accountId) requests.set(request._id, request);
    }
    await db.delete(event._id);
  }
  for (const challenge of await db.query("webAuthnChallenges").withIndex("by_device", (q) => q.eq("deviceId", deviceId)).collect()) {
    await db.delete(challenge._id);
  }
  for (const session of await db.query("sessions").withIndex("by_device_and_expiry", (q) => q.eq("deviceId", deviceId)).collect()) {
    for (const request of await db.query("signInRequests").withIndex("by_opening_session", (q) => q.eq("openedBySessionId", session._id)).collect()) {
      requests.set(request._id, request);
    }
    for (const challenge of await db.query("webAuthnChallenges").withIndex("by_session", (q) => q.eq("sessionId", session._id)).collect()) {
      await db.delete(challenge._id);
    }
    for (const event of await db.query("deviceEvents").withIndex("by_session", (q) => q.eq("sessionId", session._id)).collect()) {
      await db.delete(event._id);
    }
    for (const event of await db.query("deviceEvents").withIndex("by_deciding_session", (q) => q.eq("decidedBySessionId", session._id)).collect()) {
      await db.patch(event._id, { decidedBySessionId: undefined });
    }
    await db.delete(session._id);
  }
  for (const request of requests.values()) {
    for (const challenge of await db.query("webAuthnChallenges").withIndex("by_request", (q) => q.eq("requestId", request._id)).collect()) {
      await db.delete(challenge._id);
    }
    await db.delete(request._id);
  }
  await db.delete(deviceId);
}

/** Deletes the device's approval registrations, so no request is pushed to it. */
export async function turnOffApproval(db: DatabaseWriter, deviceId: Id<"linkedDevices">): Promise<void> {
  for (const approval of await db.query("approvalDevices").withIndex("by_device", (q) => q.eq("deviceId", deviceId)).collect()) {
    await db.delete(approval._id);
  }
}

/** Whether what happened at `at` on this device was undone by signing it out since. */
export const signedOutSince = (device: Device | null, at: number): boolean => device?.signedOutAt !== undefined && device.signedOutAt >= at;

/**
 * Joins a row that turned out to be another device's: its sessions, history and approval registration move to that
 * device, and the row goes. Only a row of the same account that nothing identifies is ever joined, so no device's
 * sessions move under another's name. A session opened before the device was last signed out ends as it moves: that
 * sign-out would have ended it, had it been known to be the device's.
 */
export async function joinDevices(db: DatabaseWriter, input: { readonly from: Device; readonly into: Device }): Promise<void> {
  const { from, into } = input;
  if (from._id === into._id || from.accountId !== into.accountId || isRecognisable(from)) return;
  for (const session of await db.query("sessions").withIndex("by_device_and_expiry", (q) => q.eq("deviceId", from._id)).collect()) {
    const ended = session.revokedAt === undefined && signedOutSince(into, session.createdAt);
    await db.patch(session._id, { deviceId: into._id, ...(ended ? { revokedAt: Date.now() } : {}) });
  }
  for (const event of await db.query("deviceEvents").withIndex("by_device", (q) => q.eq("deviceId", from._id)).collect()) {
    await db.patch(event._id, { deviceId: into._id });
  }
  await trimEveryOutcome(db, { accountId: into.accountId, deviceId: into._id });
  const approvals = await db.query("approvalDevices").withIndex("by_device", (q) => q.eq("deviceId", from._id)).collect();
  // An unidentified legacy admin's registration moves only when a phone check-in presents its token.
  const keepLegacyApproval = from.sessionAdmin === true && approvals.length > 0;
  if (!keepLegacyApproval) {
    for (const approval of approvals) await db.patch(approval._id, { deviceId: into._id });
  }
  const signedInAt = [from.lastSignedInAt, into.lastSignedInAt].filter((at) => at !== undefined);
  const signedOutAt = [from.signedOutAt, into.signedOutAt].filter((at) => at !== undefined);
  await db.patch(into._id, {
    firstSeenAt: Math.min(from.firstSeenAt, into.firstSeenAt),
    ...(signedInAt.length === 0 ? {} : { lastSignedInAt: Math.max(...signedInAt) }),
    ...(signedOutAt.length === 0 ? {} : { signedOutAt: Math.max(...signedOutAt) }),
    ...(into.phoneLinkedAt === undefined && from.phoneLinkedAt !== undefined ? { phoneLinkedAt: from.phoneLinkedAt } : {}),
    ...(into.nickname === undefined && from.nickname !== undefined ? { nickname: from.nickname } : {}),
  });
  if (!keepLegacyApproval) await db.delete(from._id);
}
