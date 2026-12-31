import { Array as Arr, Option, Schema, Struct } from "effect";
import type { WithoutSystemFields } from "convex/server";
import type { Doc, Id } from "../_generated/dataModel";
import type { DatabaseReader, DatabaseWriter } from "../_generated/server";
import { optionalField } from "./optionalField";
import { storedCaller } from "./signInCallers";

/**
 * A device's login history: one entry per passkey sign-in and one per program's sign-in request, whose outcome changes
 * as it is approved, refused or expires. Kept `EVENTS_KEPT_MS` (`crons.ts` deletes older ones), and at most
 * `MAX_EVENTS` of each outcome per device, so requests nobody answered, which anyone holding an old token can open,
 * never push out a sign-in, an approval or a refusal. Requests from no known device are limited alike, per account.
 */

type DeviceEvent = Doc<"deviceEvents">;

export const EVENTS_KEPT_MS = 90 * 24 * 60 * 60 * 1000;
export const MAX_EVENTS: Readonly<Record<DeviceEvent["outcome"], number>> = { signedIn: 100, approved: 100, refused: 50, pending: 50, expired: 50 };

export async function recordEvent(db: DatabaseWriter, event: WithoutSystemFields<DeviceEvent>): Promise<Id<"deviceEvents">> {
  const id = await db.insert("deviceEvents", event);
  await trimEvents(db, { accountId: event.accountId, maybeDeviceId: Option.fromUndefinedOr(event.deviceId), outcome: event.outcome });
  return id;
}

/** Stores an entry as changed, and limits the outcome or device it moved to. `changed` is the entry as it is stored now, but for the change. */
export async function changeEvent(db: DatabaseWriter, changed: DeviceEvent): Promise<void> {
  await db.replace(changed._id, changed);
  await trimEvents(db, { accountId: changed.accountId, maybeDeviceId: Option.fromUndefinedOr(changed.deviceId), outcome: changed.outcome });
}

interface OutcomeOfDevice {
  readonly accountId: Id<"accounts">;
  readonly maybeDeviceId: Option.Option<Id<"linkedDevices">>;
  readonly outcome: DeviceEvent["outcome"];
}

const DeviceId = Schema.declare((value: unknown): value is Id<"linkedDevices"> => typeof value === "string");
/** The index range of one device's rows, or for none, of the rows that name no device. */
const encodeDeviceRange = Schema.encodeSync(Schema.Tuple([Schema.Literal("deviceId"), Schema.OptionFromUndefinedOr(DeviceId)]));

/** The entries of one outcome of a device (or of no known device), the newest first. */
export const eventsOf = (db: DatabaseReader, { accountId, maybeDeviceId, outcome }: OutcomeOfDevice) =>
  db
    .query("deviceEvents")
    .withIndex("by_account_device_and_outcome", (q) =>
      q
        .eq("accountId", accountId)
        .eq(...encodeDeviceRange(["deviceId", maybeDeviceId]))
        .eq("outcome", outcome),
    )
    .order("desc");

/** Deletes the oldest entries of the same device and outcome beyond the limit. */
async function trimEvents(db: DatabaseWriter, of: OutcomeOfDevice): Promise<void> {
  const limit = MAX_EVENTS[of.outcome];
  const newest = await eventsOf(db, of).take(limit + 200);
  for (const old of newest.slice(limit)) await db.delete(old._id);
}

/** Limits every outcome of a device that entries were moved to. */
export async function trimEveryOutcome(
  db: DatabaseWriter,
  device: { readonly accountId: Id<"accounts">; readonly deviceId: Id<"linkedDevices"> },
): Promise<void> {
  for (const outcome of Struct.keys(MAX_EVENTS)) await trimEvents(db, { accountId: device.accountId, maybeDeviceId: Option.some(device.deviceId), outcome });
}

/** The entry of a request in one account's history; a request another account approved has one in each. */
export async function entryOfRequest(
  db: DatabaseReader,
  input: { readonly requestId: Id<"signInRequests">; readonly accountId: Id<"accounts"> },
): Promise<Option.Option<DeviceEvent>> {
  const events = await db
    .query("deviceEvents")
    .withIndex("by_request", (q) => q.eq("requestId", input.requestId))
    .take(64);
  return Arr.findFirst(events, (event) => event.accountId === input.accountId);
}

/** What an entry keeps of a request that expired, beside its programs, time and place. */
export type ExpiredRequest = Required<Pick<DeviceEvent, "expiredRequest">>["expiredRequest"];

/**
 * A request that ended without being approved or refused expired, in every account's history it is in. `maybeShown` is what
 * its approval page showed; none for one somebody answered, such as another account, which nobody is shown afterwards.
 */
export async function expireRequestEvents(
  db: DatabaseWriter,
  input: { readonly requestId: Id<"signInRequests">; readonly maybeShown: Option.Option<ExpiredRequest> },
): Promise<void> {
  for (const event of await db
    .query("deviceEvents")
    .withIndex("by_request", (q) => q.eq("requestId", input.requestId))
    .take(64)) {
    if (event.outcome !== "pending") continue;
    await changeEvent(db, {
      ...event,
      outcome: "expired",
      // An older entry's program labels can hold launch arguments.
      ...optionalField(
        "callers",
        Option.map(Option.fromUndefinedOr(event.callers), (callers) => callers.map(storedCaller)),
      ),
      ...optionalField("expiredRequest", input.maybeShown),
    });
  }
}
