import type { Doc, Id } from "../_generated/dataModel";
import type { DatabaseReader, DatabaseWriter } from "../_generated/server";

/**
 * A device's login history: one entry per passkey sign-in and one per program's sign-in request, whose outcome changes
 * as it is approved, refused or expires. Kept `EVENTS_KEPT_MS` (`crons.ts` deletes older ones), and at most
 * `MAX_EVENTS` of each outcome per device, so requests nobody answered, which anyone holding an old token can open,
 * never push out a sign-in, an approval or a refusal. Requests from no known device are limited alike, per account.
 */

type DeviceEvent = Doc<"deviceEvents">;

export const EVENTS_KEPT_MS = 90 * 24 * 60 * 60 * 1000;
export const MAX_EVENTS: Readonly<Record<DeviceEvent["outcome"], number>> = { signedIn: 100, approved: 100, refused: 50, pending: 50, expired: 50 };

export async function recordEvent(db: DatabaseWriter, event: Omit<DeviceEvent, "_id" | "_creationTime">): Promise<Id<"deviceEvents">> {
  const id = await db.insert("deviceEvents", event);
  await trimEvents(db, event);
  return id;
}

/** Changes an entry, and limits the outcome or device it moves to. */
export async function changeEvent(db: DatabaseWriter, input: { readonly event: DeviceEvent; readonly change: Partial<Omit<DeviceEvent, "_id" | "_creationTime">> }): Promise<void> {
  await db.patch(input.event._id, input.change);
  await trimEvents(db, { ...input.event, ...input.change });
}

/** The entries of one outcome of a device (or of no known device), the newest first. */
export const eventsOf = (db: DatabaseReader, input: Pick<DeviceEvent, "accountId" | "deviceId" | "outcome">) =>
  db.query("deviceEvents").withIndex("by_account_device_and_outcome", (q) =>
    q.eq("accountId", input.accountId).eq("deviceId", input.deviceId).eq("outcome", input.outcome)).order("desc");

/** Deletes the oldest entries of the same device and outcome beyond the limit. */
async function trimEvents(db: DatabaseWriter, event: Pick<DeviceEvent, "accountId" | "deviceId" | "outcome">): Promise<void> {
  const limit = MAX_EVENTS[event.outcome];
  const newest = await eventsOf(db, event).take(limit + 200);
  for (const old of newest.slice(limit)) await db.delete(old._id);
}

/** Limits every outcome of a device that entries were moved to. */
export async function trimEveryOutcome(db: DatabaseWriter, device: Pick<DeviceEvent, "accountId" | "deviceId">): Promise<void> {
  for (const outcome of Object.keys(MAX_EVENTS) as ReadonlyArray<DeviceEvent["outcome"]>) await trimEvents(db, { ...device, outcome });
}

/** The entry of a request in one account's history; a request another account approved has one in each. */
export async function eventOfRequest(db: DatabaseReader, input: { readonly requestId: Id<"signInRequests">; readonly accountId: Id<"accounts"> }): Promise<DeviceEvent | null> {
  const events = await db.query("deviceEvents").withIndex("by_request", (q) => q.eq("requestId", input.requestId)).collect();
  return events.find((event) => event.accountId === input.accountId) ?? null;
}

/** A request that ended without being approved or refused expired, in every account's history it is in. */
export async function expireRequestEvents(db: DatabaseWriter, requestId: Id<"signInRequests">): Promise<void> {
  for (const event of await db.query("deviceEvents").withIndex("by_request", (q) => q.eq("requestId", requestId)).collect()) {
    if (event.outcome === "pending") await changeEvent(db, { event, change: { outcome: "expired" } });
  }
}
