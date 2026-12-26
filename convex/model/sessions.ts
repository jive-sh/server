import type { Doc, Id } from "../_generated/dataModel";
import type { DatabaseReader, DatabaseWriter } from "../_generated/server";
import { sha256Hex } from "./tokens";

/**
 * A person's session (Alex, 2026-11-01: "a session should only be obtainable via human passkey, cicd oidc token
 * exchange, or jive mints a token and hands it off to a compute provider running an agent workflow"). This module
 * holds the first way; `pipelineSessions.ts` the second; the third waits on the compute resource kind.
 * `insertAccountSession` is the only code that writes a person's session, and a test holds every other file to that.
 */

/**
 * How long a session lasts after its last use (Alex, 2026-11-06: "Let's do session length of a day and then the each
 * use you talked about extends the expiry to a day after that moment of use"): a day from sign-in, and every call that
 * acts with it moves its expiry to a day after that call (`resolveAndExtendSession`). No upper limit: a session used
 * at least once a day never ends.
 */
export const SESSION_MS = 24 * 60 * 60 * 1000;

/** What a call made with a token that opens no live session refuses with. */
export const NOT_SIGNED_IN = "The session token opens no live session. Sign in again.";

/**
 * Opens a person's session. Callers reach it only after a passkey ceremony verified the person: directly in the
 * browser (`browser`), or through a sign-in request that ceremony approved (`signInRequest`).
 */
export async function insertAccountSession(db: DatabaseWriter, input: {
  readonly accountId: Id<"accounts">;
  readonly tokenHash: string;
  readonly origin: Doc<"sessions">["origin"];
  readonly deviceId: Id<"linkedDevices">;
  readonly passkeyId?: Id<"passkeys">;
  /** Only for a session a phone link opened: what lets it add one passkey. */
  readonly addsPasskey?: NonNullable<Doc<"sessions">["addsPasskey"]>;
}): Promise<{ readonly sessionId: Id<"sessions">; readonly expiresAt: number }> {
  const now = Date.now();
  const expiresAt = now + SESSION_MS;
  const sessionId = await db.insert("sessions", { ...input, createdAt: now, expiresAt });
  return { sessionId, expiresAt };
}

/** What lets a session a phone link opened add its one passkey; undefined when nothing does, or it was used or ran out. */
export const addPasskeyPermission = (session: Pick<Doc<"sessions">, "addsPasskey">, now: number): Doc<"sessions">["addsPasskey"] =>
  session.addsPasskey === undefined || session.addsPasskey.until <= now ? undefined : session.addsPasskey;

/**
 * The live session a presented token opens, or null when it is unknown, expired or revoked; the three are
 * deliberately indistinguishable to the caller. Every public function that acts for a person starts here or with
 * `resolveAndExtendSession`, so revoking a session stops it at once. A pipeline's token opens no person's session.
 */
export async function resolveSession(db: DatabaseReader, sessionToken: string): Promise<Doc<"sessions"> | null> {
  const tokenHash = await sha256Hex(sessionToken);
  const session = await db.query("sessions").withIndex("by_token_hash", (q) => q.eq("tokenHash", tokenHash)).unique();
  if (session === null || session.revokedAt !== undefined || session.expiresAt <= Date.now()) return null;
  return session;
}

/**
 * `resolveSession` for a call that acts with the session, which is a use: its expiry moves to `SESSION_MS` after now.
 * Queries cannot write. A foreground client calls sessions:renew to account for time spent reading.
 * Presence checks and background work use resolveSession without moving the expiry.
 */
export async function resolveAndExtendSession(db: DatabaseWriter, sessionToken: string): Promise<Doc<"sessions"> | null> {
  const session = await resolveSession(db, sessionToken);
  if (session === null) return null;
  return extendLiveSession(db, session);
}

/** Call after resolving the live session and checking any device proof in this transaction. */
export async function extendLiveSession(db: DatabaseWriter, session: Doc<"sessions">): Promise<Doc<"sessions">> {
  const expiresAt = Date.now() + SESSION_MS;
  await db.patch(session._id, { expiresAt });
  return { ...session, expiresAt };
}

/** Most recent OS passkey provider report among live sessions; undefined when none has reported. */
export function latestPasskeyProviderReport(
  sessions: ReadonlyArray<Pick<Doc<"sessions">, "createdAt" | "passkeyProviderEnabled" | "passkeyProviderUpdatedAt">>,
): { readonly enabled: boolean; readonly updatedAt?: number } | undefined {
  let latest: { readonly enabled: boolean; readonly updatedAt?: number; readonly at: number } | undefined;
  for (const entry of sessions) {
    if (entry.passkeyProviderEnabled === undefined) continue;
    const at = entry.passkeyProviderUpdatedAt ?? entry.createdAt;
    if (latest === undefined || at > latest.at || (at === latest.at && entry.passkeyProviderEnabled && !latest.enabled)) {
      latest = { enabled: entry.passkeyProviderEnabled, updatedAt: entry.passkeyProviderUpdatedAt, at };
    }
  }
  return latest === undefined ? undefined : {
    enabled: latest.enabled,
    ...(latest.updatedAt === undefined ? {} : { updatedAt: latest.updatedAt }),
  };
}
