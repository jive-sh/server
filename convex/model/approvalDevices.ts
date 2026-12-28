import { ConvexError } from "convex/values";
import { Option, Struct } from "effect";
import type { Doc, Id } from "../_generated/dataModel";
import type { DatabaseReader, DatabaseWriter } from "../_generated/server";
import { documentOf, everyDocument } from "./documents";
import { isRecognisable, isSessionAdmin } from "./linkedDevices";
import { optionalField } from "./optionalField";
import { isSignedIn } from "./sessions";

const EXPO_PUSH_TOKEN = /^(Exponent|Expo)PushToken\[[A-Za-z0-9_-]+\]$/;
const ANOTHER_ACCOUNT = "This phone already gets another account's sign-in requests. Turn session admin off on that account's device first.";
const ANOTHER_DEVICE = "Requests already go to this phone under another device. Turn session admin off there, or sign out there, first.";
const ONLY_A_PHONE = "Only the Jive app on a phone can receive sign-in requests.";

/** The device a registration is on, when that is another than the one asking. */
const otherDeviceOf = (approval: Doc<"approvalDevices">, maybeDeviceId: Option.Option<Id<"linkedDevices">>): Option.Option<Id<"linkedDevices">> =>
  Option.filter(Option.fromUndefinedOr(approval.deviceId), (deviceId) => !Option.contains(maybeDeviceId, deviceId));

/**
 * Whether another device than this one has the registration and is identified or signed in. A push token alone doesn't
 * prove the phone, so whoever learned one can't take the registration of such a device.
 */
export async function isHeldByAnother(
  db: DatabaseReader,
  input: {
    readonly approval: Doc<"approvalDevices">;
    readonly maybeDeviceId: Option.Option<Id<"linkedDevices">>;
  },
): Promise<boolean> {
  const maybeHolder = await documentOf(db, otherDeviceOf(input.approval, input.maybeDeviceId));
  return Option.isSome(maybeHolder) && (isRecognisable(maybeHolder.value) || (await isSignedIn(db, maybeHolder.value._id)));
}

export const registrationWithToken = async (db: DatabaseReader, expoPushToken: string): Promise<Option.Option<Doc<"approvalDevices">>> =>
  Option.fromNullOr(
    await db
      .query("approvalDevices")
      .withIndex("by_expo_push_token", (q) => q.eq("expoPushToken", expoPushToken))
      .unique(),
  );

/**
 * Registers the calling phone's push token after its session admin assertion. A token already registered moves to
 * this device: a token names one app on one phone. It proves nothing of who holds that phone, so one registered to another
 * account is refused whatever device it is on (only that account turns it off), and one another device holds
 * (`isHeldByAnother`) is refused until that device's session admin role is off.
 */
export async function registerApproval(
  db: DatabaseWriter,
  input: {
    readonly session: Doc<"sessions">;
    readonly expoPushToken: string;
    readonly label: string;
  },
): Promise<void> {
  const { accountId } = input.session;
  const maybeDeviceId = Option.fromUndefinedOr(input.session.deviceId);
  if (!EXPO_PUSH_TOKEN.test(input.expoPushToken)) throw new ConvexError("That is not an Expo push token.");
  const maybeDevice = await documentOf(db, maybeDeviceId);
  // Only the app on a phone has a push token, so a device not known to be anything else is one.
  if (Option.exists(maybeDevice, ({ kind }) => kind !== "phone" && kind !== "unknown")) throw new ConvexError(ONLY_A_PHONE);
  const typedLabel = input.label.trim();
  const label = typedLabel.slice(0, 80) || "Phone";
  const maybeExisting = await registrationWithToken(db, input.expoPushToken);
  if (Option.isNone(maybeExisting)) {
    await db.insert("approvalDevices", {
      accountId,
      expoPushToken: input.expoPushToken,
      label,
      createdAt: Date.now(),
      ...optionalField("deviceId", maybeDeviceId),
    });
  } else {
    const existing = maybeExisting.value;
    if (existing.accountId !== accountId) throw new ConvexError(ANOTHER_ACCOUNT);
    if (await isHeldByAnother(db, { approval: existing, maybeDeviceId })) throw new ConvexError(ANOTHER_DEVICE);
    await db.replace(existing._id, { ...Struct.omit(existing, ["deviceId"]), label, ...optionalField("deviceId", maybeDeviceId) });
    const maybeLeft = await documentOf(db, otherDeviceOf(existing, maybeDeviceId));
    if (Option.isSome(maybeLeft)) await db.patch(maybeLeft.value._id, { sessionAdmin: false });
  }
  if (Option.isSome(maybeDevice) && maybeDevice.value.kind === "unknown") {
    const isUnnamed = Option.isNone(Option.fromUndefinedOr(maybeDevice.value.osName));
    await db.patch(maybeDevice.value._id, { kind: "phone", ...(isUnnamed && typedLabel !== "" ? { osName: label } : {}) });
  }
}

/** Only the registered clients of devices with the role can receive requests. */
export async function approvalRegistrations(db: DatabaseReader, accountId: Id<"accounts">): Promise<Doc<"approvalDevices">[]> {
  const registrations = await everyDocument(
    db.query("approvalDevices").withIndex("by_account", (q) => q.eq("accountId", accountId)),
    "approval registrations on this account",
  );
  const selected: Doc<"approvalDevices">[] = [];
  for (const registration of registrations) {
    const maybeDevice = await documentOf(db, Option.fromUndefinedOr(registration.deviceId));
    if (Option.exists(maybeDevice, (device) => device.accountId === accountId && isSessionAdmin(device))) selected.push(registration);
  }
  return selected;
}
