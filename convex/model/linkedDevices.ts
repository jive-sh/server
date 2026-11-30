import type { Doc, Id } from "../_generated/dataModel";
import type { DatabaseReader, DatabaseWriter } from "../_generated/server";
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
  return await db.insert("linkedDevices", device);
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
 * Joins a row that turned out to be another device's: its sessions, history and approval registration move to that
 * device, and the row goes. Only a row of the same account that nothing identifies is ever joined, so no device's
 * sessions move under another's name.
 */
export async function joinDevices(db: DatabaseWriter, input: { readonly from: Device; readonly into: Device }): Promise<void> {
  const { from, into } = input;
  if (from._id === into._id || from.accountId !== into.accountId || isRecognisable(from)) return;
  for (const session of await db.query("sessions").withIndex("by_device_and_expiry", (q) => q.eq("deviceId", from._id)).collect()) {
    await db.patch(session._id, { deviceId: into._id });
  }
  for (const event of await db.query("deviceEvents").withIndex("by_device", (q) => q.eq("deviceId", from._id)).collect()) {
    await db.patch(event._id, { deviceId: into._id });
  }
  for (const approval of await db.query("approvalDevices").withIndex("by_device", (q) => q.eq("deviceId", from._id)).collect()) {
    await db.patch(approval._id, { deviceId: into._id });
  }
  const signedInAt = [from.lastSignedInAt, into.lastSignedInAt].filter((at) => at !== undefined);
  await db.patch(into._id, {
    firstSeenAt: Math.min(from.firstSeenAt, into.firstSeenAt),
    ...(signedInAt.length === 0 ? {} : { lastSignedInAt: Math.max(...signedInAt) }),
    ...(into.phoneLinkedAt === undefined && from.phoneLinkedAt !== undefined ? { phoneLinkedAt: from.phoneLinkedAt } : {}),
    ...(into.nickname === undefined && from.nickname !== undefined ? { nickname: from.nickname } : {}),
  });
  await db.delete(from._id);
}
