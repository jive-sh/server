import { ConvexError } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import type { DatabaseReader, DatabaseWriter } from "../_generated/server";
import { isRecognisable, liveSessionsOf } from "./linkedDevices";

const EXPO_PUSH_TOKEN = /^(Exponent|Expo)PushToken\[[A-Za-z0-9_-]+\]$/;
const ANOTHER_ACCOUNT = "This phone already gets another account's sign-in requests. Turn session admin off on that account's device first.";
const ANOTHER_DEVICE = "Requests already go to this phone under another device. Turn session admin off there, or sign out there, first.";
const ONLY_A_PHONE = "Only the Jive app on a phone can receive sign-in requests.";

/**
 * Whether another device than this one has the registration and is identified or signed in. A push token alone doesn't
 * prove the phone, so whoever learned one can't take the registration of such a device.
 */
export async function isHeldByAnother(db: DatabaseReader, input: {
  readonly approval: Doc<"approvalDevices">;
  readonly deviceId: Id<"linkedDevices"> | undefined;
}): Promise<boolean> {
  const { approval, deviceId } = input;
  if (approval.deviceId === undefined || approval.deviceId === deviceId) return false;
  const holder = await db.get(approval.deviceId);
  return holder !== null && (isRecognisable(holder) || (await liveSessionsOf(db, holder._id)).length > 0);
}

/**
 * Registers the calling phone's push token after its session admin assertion. A token already registered moves to
 * this device: a token names one app on one phone. It proves nothing of who holds that phone, so one registered to another
 * account is refused whatever device it is on (only that account turns it off), and one another device holds
 * (`isHeldByAnother`) is refused until that device's session admin role is off.
 */
export async function registerApproval(db: DatabaseWriter, input: {
  readonly session: Doc<"sessions">;
  readonly expoPushToken: string;
  readonly label: string;
}): Promise<void> {
  const { accountId, deviceId } = input.session;
  if (!EXPO_PUSH_TOKEN.test(input.expoPushToken)) throw new ConvexError("That is not an Expo push token.");
  const device = deviceId === undefined ? null : await db.get(deviceId);
  // Only the app on a phone has a push token, so a device not known to be anything else is one.
  if (device !== null && device.kind !== "phone" && device.kind !== "unknown") throw new ConvexError(ONLY_A_PHONE);
  const label = input.label.trim().slice(0, 80) || "Phone";
  const existing = await db.query("approvalDevices").withIndex("by_expo_push_token", (q) => q.eq("expoPushToken", input.expoPushToken)).unique();
  if (existing !== null && existing.accountId !== accountId) throw new ConvexError(ANOTHER_ACCOUNT);
  if (existing !== null && await isHeldByAnother(db, { approval: existing, deviceId })) throw new ConvexError(ANOTHER_DEVICE);
  if (existing === null) {
    await db.insert("approvalDevices", { accountId, expoPushToken: input.expoPushToken, label, createdAt: Date.now(), ...(deviceId === undefined ? {} : { deviceId }) });
  } else {
    await db.patch(existing._id, { label, deviceId });
    if (existing.deviceId !== undefined && existing.deviceId !== deviceId && await db.get(existing.deviceId) !== null) {
      await db.patch(existing.deviceId, { sessionAdmin: false });
    }
  }
  if (device !== null && device.kind === "unknown") {
    await db.patch(device._id, { kind: "phone", ...(device.osName === undefined && input.label.trim() !== "" ? { osName: label } : {}) });
  }
}

/** Only the registered clients of devices with the role can receive requests. */
export async function approvalRegistrations(db: DatabaseReader, accountId: Id<"accounts">): Promise<Doc<"approvalDevices">[]> {
  const registrations = await db.query("approvalDevices").withIndex("by_account", (q) => q.eq("accountId", accountId)).collect();
  const selected: Doc<"approvalDevices">[] = [];
  for (const registration of registrations) {
    const device = registration.deviceId === undefined ? null : await db.get(registration.deviceId);
    if (device?.accountId === accountId && device.sessionAdmin === true) selected.push(registration);
  }
  return selected;
}
