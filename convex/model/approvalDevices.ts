import { ConvexError } from "convex/values";
import type { Doc } from "../_generated/dataModel";
import type { DatabaseWriter } from "../_generated/server";

const EXPO_PUSH_TOKEN = /^(Exponent|Expo)PushToken\[[A-Za-z0-9_-]+\]$/;
const ANOTHER_ACCOUNT = "This phone already gets another account's sign-in requests. Turn phone approval off in that account first.";
const ONLY_A_PHONE = "Only the Jive app on a phone can receive sign-in requests.";

/**
 * Registers the calling device's push token, the one way remote approval is turned on. A token already registered moves to
 * this device: a token names one app on one phone. It proves nothing of who holds that phone, so one registered to another
 * account is refused whatever device it is on: only that account turns it off.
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
  if (existing === null) {
    await db.insert("approvalDevices", { accountId, expoPushToken: input.expoPushToken, label, createdAt: Date.now(), ...(deviceId === undefined ? {} : { deviceId }) });
  } else {
    await db.patch(existing._id, { label, deviceId });
  }
  if (device !== null && device.kind === "unknown") {
    await db.patch(device._id, { kind: "phone", ...(device.osName === undefined && input.label.trim() !== "" ? { osName: label } : {}) });
  }
}
