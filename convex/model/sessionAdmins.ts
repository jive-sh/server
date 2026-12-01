import { ConvexError } from "convex/values";
import type { Doc } from "../_generated/dataModel";
import type { DatabaseReader } from "../_generated/server";
import { NOT_SIGNED_IN, resolveSession } from "./sessions";

export const UPDATE_FOR_SESSIONS = "Update Jive to manage sessions and sign-in approvals.";
export const SESSION_ADMIN_REQUIRED = "Only a session admin can do that.";
export const NO_LINKED_DEVICE = "Check in this device before changing its session admin setting.";

export async function sessionDevice(db: DatabaseReader, session: Doc<"sessions">): Promise<Doc<"linkedDevices"> | null> {
  const device = session.deviceId === undefined ? null : await db.get(session.deviceId);
  return device?.accountId === session.accountId ? device : null;
}

export async function requireSessionAdmin(db: DatabaseReader, session: Doc<"sessions">): Promise<Doc<"linkedDevices">> {
  const device = await sessionDevice(db, session);
  if (device?.sessionAdmin !== true) throw new ConvexError(SESSION_ADMIN_REQUIRED);
  return device;
}

export async function adminSession(db: DatabaseReader, token: string): Promise<{ session: Doc<"sessions">; device: Doc<"linkedDevices"> }> {
  const session = await resolveSession(db, token);
  if (session === null) throw new ConvexError(NOT_SIGNED_IN);
  return { session, device: await requireSessionAdmin(db, session) };
}
