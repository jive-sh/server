import { ConvexError } from "convex/values";
import { Option, pipe } from "effect";
import type { Doc } from "../_generated/dataModel";
import type { DatabaseReader } from "../_generated/server";
import { documentOf } from "./documents";
import { isSessionAdmin } from "./linkedDevices";
import { liveSession, notSignedIn } from "./sessions";

export const UPDATE_FOR_SESSIONS = "Update Jive to manage sessions and sign-in approvals.";
export const SESSION_ADMIN_REQUIRED = "Only a session admin can do that.";
export const NO_LINKED_DEVICE = "Check in this device before changing its session admin setting.";

/** The device the session is on; none when it has none, or names another account's. */
export const deviceOfSession = async (db: DatabaseReader, session: Doc<"sessions">): Promise<Option.Option<Doc<"linkedDevices">>> =>
  Option.filter(await documentOf(db, Option.fromUndefinedOr(session.deviceId)), (device) => device.accountId === session.accountId);

export const requireSessionAdmin = async (db: DatabaseReader, session: Doc<"sessions">): Promise<Doc<"linkedDevices">> =>
  pipe(
    await deviceOfSession(db, session),
    Option.filter(isSessionAdmin),
    Option.getOrThrowWith(() => new ConvexError(SESSION_ADMIN_REQUIRED)),
  );

export async function adminSession(db: DatabaseReader, token: string): Promise<{ session: Doc<"sessions">; device: Doc<"linkedDevices"> }> {
  const session = Option.getOrThrowWith(await liveSession(db, token), notSignedIn);
  return { session, device: await requireSessionAdmin(db, session) };
}
