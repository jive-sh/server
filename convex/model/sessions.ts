import type { Scheduler } from "convex/server";
import { ConvexError } from "convex/values";
import { Array as Arr, Effect, Option, Result, Schema, pipe } from "effect";
import type { Doc, Id } from "../_generated/dataModel";
import type { DatabaseReader, DatabaseWriter } from "../_generated/server";
import { documentOf, everyDocument } from "./documents";
import { optionalField } from "./optionalField";
import { deriveOrgMaster } from "./orgSessionToken";
import { sealWithDeploymentKey, type SealedValue } from "./sealing";
import { enqueueAccountSessionUpsert, needsCoarseRenewalSync, type SessionSyncMutationCtx } from "./sessionSync";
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
 * acts with it moves its expiry to a day after that call (`extendedSession`), written in steps of `RENEWAL_STEP_MS`. No upper limit: a session used
 * at least once a day never ends.
 */
export const SESSION_MS = 24 * 60 * 60 * 1000;

/**
 * The least a use moves a session's end before the new end is written (`extendLiveSession`), so a session ends between
 * 23 h 45 min and 24 h after its last use. Each write ends every cached query that read the session row, and a program
 * that uses its session every few seconds would otherwise make each of them miss.
 */
export const RENEWAL_STEP_MS = 15 * 60 * 1000;

/** What a call made with a token that opens no live session refuses with. */
export const NOT_SIGNED_IN = "The session token opens no live session. Sign in again.";

export const notSignedIn = () => new ConvexError(NOT_SIGNED_IN);

/** The passkey that authorized a phone link's session to add one passkey, and until when. */
type PermissionToAddPasskey = Required<Pick<Doc<"sessions">, "addsPasskey">>["addsPasskey"];

/**
 * Opens a person's session. Callers reach it only after a passkey ceremony verified the person: directly in the
 * browser (`browser`), or through a sign-in request that ceremony approved (`signInRequest`).
 */
export async function insertAccountSession(
  db: DatabaseWriter,
  input: {
    readonly accountId: Id<"accounts">;
    readonly tokenHash: string;
    readonly origin: Doc<"sessions">["origin"];
    readonly deviceId: Id<"linkedDevices">;
    readonly maybePasskeyId: Option.Option<Id<"passkeys">>;
    /** Only for a session a phone link opened: what lets it add one passkey. */
    readonly maybeAddsPasskey: Option.Option<PermissionToAddPasskey>;
    readonly maybeSealedOrgMaster: Option.Option<SealedValue>;
  },
): Promise<{ readonly sessionId: Id<"sessions">; readonly expiresAt: number }> {
  const { maybePasskeyId, maybeAddsPasskey, maybeSealedOrgMaster, ...named } = input;
  const now = Date.now();
  const expiresAt = now + SESSION_MS;
  const sessionId = await db.insert("sessions", {
    ...named,
    ...optionalField("passkeyId", maybePasskeyId),
    ...optionalField("addsPasskey", maybeAddsPasskey),
    ...Option.match(maybeSealedOrgMaster, {
      onNone: () => ({}),
      onSome: ({ sealed, keyVersion }) => ({ sealedOrgMaster: sealed, orgMasterKeyVersion: keyVersion, lastSyncedExpiresAt: expiresAt }),
    }),
    createdAt: now,
    expiresAt,
  });
  return { sessionId, expiresAt };
}

/** Derives and seals a session's intermediate `orgMaster` under `CONNECTION_KEY`, or none when sealing is unavailable. */
export async function sealOrgMasterForSession(sessionToken: string): Promise<Option.Option<SealedValue>> {
  const orgMaster = await deriveOrgMaster(sessionToken);
  const sealed = await Effect.runPromise(Effect.result(sealWithDeploymentKey(orgMaster)));
  return Result.isSuccess(sealed) ? Option.some(sealed.success) : Option.none();
}

/** What lets a session a phone link opened add its one passkey; none when nothing does, or it was used or ran out. */
export const permissionToAddPasskey = (session: Pick<Doc<"sessions">, "addsPasskey">, now: number): Option.Option<PermissionToAddPasskey> =>
  Option.filter(Option.fromUndefinedOr(session.addsPasskey), ({ until }) => until > now);

/** Whether the session was signed out, with its device or by itself. */
export const isRevoked = (session: Pick<Doc<"sessions">, "revokedAt">): boolean => Option.isSome(Option.fromUndefinedOr(session.revokedAt));

/** The index range of the sessions nobody revoked. */
const encodeNotRevoked = Schema.encodeSync(Schema.Tuple([Schema.Literal("revokedAt"), Schema.OptionFromUndefinedOr(Schema.Never)]));

/** The live sessions of the account, the first to expire first. A session leaves the range as soon as it is revoked. */
const liveSessionRangeOfAccount = (db: DatabaseReader, accountId: Id<"accounts">) =>
  db.query("sessions").withIndex("by_account_revocation_and_expiry", (q) =>
    q
      .eq("accountId", accountId)
      .eq(...encodeNotRevoked(["revokedAt", Option.none()]))
      .gt("expiresAt", Date.now()),
  );

/** A session's place in `liveSessionRangeOfAccount`: its expiry, then its creation time for sessions that expire together. */
export interface LiveSessionPosition {
  readonly expiresAt: number;
  readonly creationTime: number;
}

/**
 * Up to `limit` live sessions of the account in `liveSessionRangeOfAccount`'s order, from the first, or after the session
 * at `maybeAfter`. A session never moves earlier in that order (a renewal only moves its expiry later), so a walk that
 * goes on from the last session it read misses no session that is still live. Two index ranges at most.
 */
export async function liveSessionsOfAccountAfter(
  db: DatabaseReader,
  input: { readonly accountId: Id<"accounts">; readonly maybeAfter: Option.Option<LiveSessionPosition>; readonly limit: number },
): Promise<ReadonlyArray<Doc<"sessions">>> {
  const { accountId, maybeAfter, limit } = input;
  if (Option.isNone(maybeAfter)) return await liveSessionRangeOfAccount(db, accountId).take(limit);
  const { expiresAt, creationTime } = maybeAfter.value;
  const now = Date.now();
  const expiringTogether =
    expiresAt > now
      ? await db
          .query("sessions")
          .withIndex("by_account_revocation_and_expiry", (q) =>
            q
              .eq("accountId", accountId)
              .eq(...encodeNotRevoked(["revokedAt", Option.none()]))
              .eq("expiresAt", expiresAt)
              .gt("_creationTime", creationTime),
          )
          .take(limit)
      : [];
  if (expiringTogether.length === limit) return expiringTogether;
  const expiringLater = await db
    .query("sessions")
    .withIndex("by_account_revocation_and_expiry", (q) =>
      q
        .eq("accountId", accountId)
        .eq(...encodeNotRevoked(["revokedAt", Option.none()]))
        .gt("expiresAt", Math.max(expiresAt, now)),
    )
    .take(limit - expiringTogether.length);
  return [...expiringTogether, ...expiringLater];
}

/** Every live session of the account, the first to expire first. */
export const liveSessionsOfAccount = (db: DatabaseReader, accountId: Id<"accounts">): Promise<ReadonlyArray<Doc<"sessions">>> =>
  everyDocument(liveSessionRangeOfAccount(db, accountId), "live sessions on this account");

/** Whether the account has a live session, from one read. */
export const hasLiveSession = async (db: DatabaseReader, accountId: Id<"accounts">): Promise<boolean> =>
  Option.isSome(Option.fromNullOr(await liveSessionRangeOfAccount(db, accountId).first()));

const DeviceId = Schema.declare((value: unknown): value is Id<"linkedDevices"> => typeof value === "string");
const encodeDevice = Schema.encodeSync(Schema.Tuple([Schema.Literal("deviceId"), Schema.OptionFromUndefinedOr(DeviceId)]));

/** The live sessions on a device, or for none, those on no device. A session leaves the range as soon as it is revoked. */
export const liveSessionsOnDevice = (db: DatabaseReader, maybeDeviceId: Option.Option<Id<"linkedDevices">>) =>
  db.query("sessions").withIndex("by_device_revocation_and_expiry", (q) =>
    q
      .eq(...encodeDevice(["deviceId", maybeDeviceId]))
      .eq(...encodeNotRevoked(["revokedAt", Option.none()]))
      .gt("expiresAt", Date.now()),
  );

/** Whether the device has a live session. */
export const isSignedIn = async (db: DatabaseReader, deviceId: Id<"linkedDevices">): Promise<boolean> =>
  Option.isSome(Option.fromNullOr(await liveSessionsOnDevice(db, Option.some(deviceId)).first()));

/** These sessions under the device each is on; one on no device is left out. */
export function sessionsByDevice(sessions: ReadonlyArray<Doc<"sessions">>): ReadonlyMap<Id<"linkedDevices">, ReadonlyArray<Doc<"sessions">>> {
  const byDevice = new Map<Id<"linkedDevices">, Array<Doc<"sessions">>>();
  for (const session of sessions) {
    const maybeDeviceId = Option.fromUndefinedOr(session.deviceId);
    if (Option.isNone(maybeDeviceId)) continue;
    const maybeOnIt = Option.fromUndefinedOr(byDevice.get(maybeDeviceId.value));
    if (Option.isSome(maybeOnIt)) maybeOnIt.value.push(session);
    else byDevice.set(maybeDeviceId.value, [session]);
  }
  return byDevice;
}

/** The devices of these sessions, each once. */
export const devicesOf = (sessions: ReadonlyArray<Doc<"sessions">>): ReadonlyArray<Id<"linkedDevices">> => [...sessionsByDevice(sessions).keys()];

/** Whether this is the device the session is on. */
export const isOnDevice = (session: Pick<Doc<"sessions">, "deviceId">, deviceId: Id<"linkedDevices">): boolean =>
  Option.contains(Option.fromUndefinedOr(session.deviceId), deviceId);

/** Whether the session can still be used: neither revoked nor expired. */
export const isLive = (session: Pick<Doc<"sessions">, "revokedAt" | "expiresAt">): boolean => !isRevoked(session) && session.expiresAt > Date.now();

/**
 * The live session a presented token opens; none when it is unknown, expired or revoked, and the three are
 * deliberately indistinguishable to the caller. Every public function that acts for a person starts here or with
 * `extendedSession`, so revoking a session stops it at once. A pipeline's token opens no person's session.
 */
export async function liveSession(db: DatabaseReader, sessionToken: string): Promise<Option.Option<Doc<"sessions">>> {
  const tokenHash = await sha256Hex(sessionToken);
  return pipe(
    Option.fromNullOr(
      await db
        .query("sessions")
        .withIndex("by_token_hash", (q) => q.eq("tokenHash", tokenHash))
        .unique(),
    ),
    Option.filter(isLive),
  );
}

/**
 * `liveSession` for a call that acts with the session, which is a use: its expiry moves to `SESSION_MS` after now.
 * Queries cannot write. A foreground client calls sessions:renew to account for time spent reading.
 * Presence checks and background work use `liveSession` without moving the expiry.
 */
export async function extendedSession(
  db: DatabaseWriter,
  sessionToken: string,
  maybeScheduler: Option.Option<Scheduler> = Option.none(),
): Promise<Option.Option<Doc<"sessions">>> {
  const maybeSession = await liveSession(db, sessionToken);
  return Option.isNone(maybeSession)
    ? maybeSession
    : Option.some(
        await extendLiveSession(db, maybeSession.value, {
          maybeSessionToken: Option.some(sessionToken),
          maybeScheduler,
        }),
      );
}

/** The account of a session; none when there is no session, or its account was deleted. */
export const accountOf = (db: DatabaseReader, maybeSession: Option.Option<Doc<"sessions">>): Promise<Option.Option<Doc<"accounts">>> =>
  documentOf(
    db,
    Option.map(maybeSession, ({ accountId }) => accountId),
  );

export interface ExtendSessionOptions {
  readonly maybeScheduler: Option.Option<Scheduler>;
  readonly maybeSessionToken: Option.Option<string>;
}

const NO_EXTEND_OPTIONS: ExtendSessionOptions = {
  maybeScheduler: Option.none(),
  maybeSessionToken: Option.none(),
};

/** Call after resolving the live session and checking any device proof in this transaction. */
export async function extendLiveSession(
  db: DatabaseWriter,
  session: Doc<"sessions">,
  options: ExtendSessionOptions = NO_EXTEND_OPTIONS,
): Promise<Doc<"sessions">> {
  const expiresAt = Date.now() + SESSION_MS;
  const { maybeScheduler, maybeSessionToken } = options;
  const syncCtx: SessionSyncMutationCtx = { db, maybeScheduler };
  const hasSealedMaster = Option.isSome(Option.fromUndefinedOr(session.sealedOrgMaster));
  if (!hasSealedMaster && Option.isSome(maybeSessionToken)) {
    const maybeSealed = await sealOrgMasterForSession(maybeSessionToken.value);
    if (Option.isSome(maybeSealed)) {
      const { sealed, keyVersion } = maybeSealed.value;
      await db.patch(session._id, {
        expiresAt,
        sealedOrgMaster: sealed,
        orgMasterKeyVersion: keyVersion,
        lastSyncedExpiresAt: expiresAt,
      });
      await enqueueAccountSessionUpsert(syncCtx, { accountId: session.accountId, sessionId: session._id });
      return { ...session, expiresAt, sealedOrgMaster: sealed, orgMasterKeyVersion: keyVersion, lastSyncedExpiresAt: expiresAt };
    }
  }
  // A use that would move the end less than a step writes nothing, so the session row, and every cached query that read
  // it, stays as it was. Revoking writes its own field, so it still ends the session at once.
  if (expiresAt - session.expiresAt < RENEWAL_STEP_MS) return session;
  const shouldSync = hasSealedMaster && needsCoarseRenewalSync(session, expiresAt);
  await db.patch(session._id, { expiresAt, ...(shouldSync ? { lastSyncedExpiresAt: expiresAt } : {}) });
  if (shouldSync) {
    await enqueueAccountSessionUpsert(syncCtx, { accountId: session.accountId, sessionId: session._id });
  }
  return { ...session, expiresAt, ...(shouldSync ? { lastSyncedExpiresAt: expiresAt } : {}) };
}

export interface PasskeyProviderReport {
  readonly enabled: boolean;
  /** Absent on a report from before the time was kept. */
  readonly maybeUpdatedAt: Option.Option<number>;
}

/** Most recent OS passkey provider report among live sessions; none when no session has reported. */
export function newestPasskeyProviderReport(
  sessions: ReadonlyArray<Pick<Doc<"sessions">, "createdAt" | "passkeyProviderEnabled" | "passkeyProviderUpdatedAt">>,
): Option.Option<PasskeyProviderReport> {
  const reports = Arr.getSomes(
    sessions.map((session) =>
      Option.map(Option.fromUndefinedOr(session.passkeyProviderEnabled), (enabled) => {
        const maybeUpdatedAt = Option.fromUndefinedOr(session.passkeyProviderUpdatedAt);
        return { enabled, maybeUpdatedAt, at: Option.getOrElse(maybeUpdatedAt, () => session.createdAt) };
      }),
    ),
  );
  if (reports.length === 0) return Option.none();
  const { enabled, maybeUpdatedAt } = reports.reduce((latest, report) =>
    report.at > latest.at || (report.at === latest.at && report.enabled && !latest.enabled) ? report : latest,
  );
  return Option.some({ enabled, maybeUpdatedAt });
}
