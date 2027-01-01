import { v, type Infer } from "convex/values";
import { Array as Arr, Effect, Option, Result, pipe } from "effect";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { internalAction, internalMutation, internalQuery, type ActionCtx } from "./_generated/server";
import { documentOf } from "./model/documents";
import { shownNameOf } from "./model/linkedDevices";
import { optionalField } from "./model/optionalField";
import {
  orgSessionTokenHashFromMaster,
  SESSION_SYNC_SECRET_PREFIX,
  SESSION_SYNC_SIGNATURE_HEADER,
  SESSION_SYNC_TIMESTAMP_HEADER,
  signSessionSyncPush,
  syncUrlForServer,
} from "./model/orgSessionToken";
import { membershipIn } from "./model/organizationMembership";
import { syncedPasskeysOf, type SyncedPasskey } from "./model/passkeys";
import { openWithDeploymentKey, sealWithDeploymentKey } from "./model/sealing";
import { exactEndOf, isLiveIn } from "./model/sessions";
import {
  DELIVERY_IS_LOST_AFTER_MS,
  enqueueHeartbeat,
  enqueueOutboxEvent,
  isDue,
  MOST_ORGANIZATIONS_A_JOB_READS,
  NO_DELIVERY_RECORDED_BELOW,
  queueSnapshotStep,
  settleDelivery,
  syncCtxOf,
  syncStateOf,
} from "./model/sessionSync";
import { sessionSyncOutboxEvent, syncedPasskey } from "./model/sessionSyncValues";
import { mintSecret } from "./model/tokens";

/**
 * Push-sync delivery from `@jive-sh/server` to each organization's Convex server (`POST /jive/session-sync`).
 *
 * Strictly enforces Alex's ownership boundary:
 * - `@jive-sh/server` owns user identity (`sessions`), public passkeys (`passkeys`), and org membership (`organizationMemberships`).
 * - Push payloads carry ONLY `{ sessionId, accountId, orgTokenHash, deviceId, deviceName, expiresAt, passkeys }` on upsert/snapshot
 *   and `{ accountId, passkeys }` on `syncPasskeys` (public `credentialId` and `publicKey` only — never `role`,
 *   never resource permissions, never the raw `sessionToken`).
 * - Every query uses an explicit index with bounded `.take(...)` / pagination (zero unbounded `.collect()`).
 */

const PUSH_TIMEOUT_MS = 1_500;
const OUTBOX_BATCH_SIZE = 25;
const HEARTBEAT_INTERVAL_MS = 2 * 60 * 1000;
const MAX_BACKOFF_MS = 60_000;

const pendingEntryValidator = v.object({
  outboxId: v.id("orgSessionSyncOutbox"),
  seq: v.number(),
  attempts: v.number(),
  nextAttemptAt: v.number(),
  event: sessionSyncOutboxEvent,
});

interface SyncedSessionWire {
  readonly sessionId: string;
  readonly accountId: string;
  readonly orgTokenHash: string;
  readonly maybeDeviceId: Option.Option<string>;
  readonly maybeDeviceName: Option.Option<string>;
  readonly expiresAt: number;
  readonly passkeys: ReadonlyArray<SyncedPasskey>;
}

const encodeWireSession = (session: SyncedSessionWire) => ({
  sessionId: session.sessionId,
  accountId: session.accountId,
  orgTokenHash: session.orgTokenHash,
  ...optionalField("deviceId", session.maybeDeviceId),
  ...optionalField("deviceName", session.maybeDeviceName),
  expiresAt: session.expiresAt,
  passkeys: session.passkeys,
});

const syncedDeviceName = (maybeDevice: Option.Option<Doc<"linkedDevices">>, accountId: Id<"accounts">): Option.Option<string> =>
  pipe(
    maybeDevice,
    Option.filter((device) => device.accountId === accountId),
    Option.flatMap(shownNameOf),
    Option.filter((name) => name.trim().length > 0),
  );

const encodeWireEvent = (event: PushEventWire) => {
  switch (event.kind) {
    case "upsert":
      return { kind: "upsert" as const, session: encodeWireSession(event.session) };
    case "snapshot":
      return { kind: "snapshot" as const, sessions: event.sessions.map(encodeWireSession) };
    default:
      return event;
  }
};

type PushEventWire =
  | { readonly kind: "upsert"; readonly session: SyncedSessionWire }
  | { readonly kind: "revoke"; readonly sessionId: string; readonly revokedAt: number }
  | { readonly kind: "revokeAccount"; readonly accountId: string; readonly revokedAt: number }
  | { readonly kind: "heartbeat" }
  | { readonly kind: "snapshot"; readonly sessions: ReadonlyArray<SyncedSessionWire> }
  | { readonly kind: "syncPasskeys"; readonly accountId: string; readonly passkeys: ReadonlyArray<SyncedPasskey> };

const backoffMs = (attempts: number): number => Math.min(MAX_BACKOFF_MS, 1_000 * 2 ** Math.min(attempts, 6));

/** Configures (or rotates) an organization's session-sync secret and optionally enqueues an initial snapshot sync. */
export const configureOrganization = internalAction({
  args: {
    organizationId: v.id("organizations"),
    syncSecret: v.optional(v.string()),
    syncUrlOverride: v.optional(v.string()),
    deferInitialSync: v.optional(v.boolean()),
  },
  returns: v.object({ syncSecret: v.string() }),
  handler: async (ctx, { organizationId, ...asked }): Promise<{ syncSecret: string }> => {
    const syncSecret = Option.getOrElse(Option.fromUndefinedOr(asked.syncSecret), () => mintSecret(SESSION_SYNC_SECRET_PREFIX));
    const sealed = await Effect.runPromise(sealWithDeploymentKey(syncSecret));
    await ctx.runMutation(internal.sessionSync.recordConfiguration, {
      organizationId,
      sealedSyncSecret: sealed.sealed,
      syncSecretKeyVersion: sealed.keyVersion,
      ...optionalField("syncUrlOverride", Option.fromUndefinedOr(asked.syncUrlOverride)),
      ...optionalField("deferInitialSync", Option.fromUndefinedOr(asked.deferInitialSync)),
    });
    return { syncSecret };
  },
});

export const recordConfiguration = internalMutation({
  args: {
    organizationId: v.id("organizations"),
    sealedSyncSecret: v.string(),
    syncSecretKeyVersion: v.number(),
    syncUrlOverride: v.optional(v.string()),
    deferInitialSync: v.optional(v.boolean()),
  },
  returns: v.null(),
  handler: async (ctx, { organizationId, sealedSyncSecret, syncSecretKeyVersion, ...asked }) => {
    const maybeExisting = Option.fromNullOr(
      await ctx.db
        .query("orgSessionSyncState")
        .withIndex("by_organization", (q) => q.eq("organizationId", organizationId))
        .unique(),
    );
    const maybeOverride = Option.fromUndefinedOr(asked.syncUrlOverride);
    if (Option.isNone(maybeExisting)) {
      await ctx.db.insert("orgSessionSyncState", {
        organizationId,
        nextSeq: 1,
        lastConfirmedSeq: 0,
        sealedSyncSecret,
        syncSecretKeyVersion,
        ...optionalField("syncUrlOverride", maybeOverride),
        delivery: { kind: "idle" },
      });
    } else {
      await ctx.db.patch(maybeExisting.value._id, {
        sealedSyncSecret,
        syncSecretKeyVersion,
        ...optionalField("syncUrlOverride", maybeOverride),
      });
    }
    if (!Option.contains(Option.fromUndefinedOr(asked.deferInitialSync), true)) {
      await enqueueOutboxEvent(syncCtxOf(ctx), organizationId, { kind: "snapshot" });
    }
  },
});

const drainBatchAnswer = v.union(
  v.null(),
  v.object({
    organizationName: v.string(),
    syncUrl: v.string(),
    sealedSyncSecret: v.string(),
    syncSecretKeyVersion: v.number(),
    entries: v.array(pendingEntryValidator),
  }),
);

export const readPendingOutbox = internalQuery({
  args: { organizationId: v.id("organizations"), now: v.number() },
  returns: drainBatchAnswer,
  handler: async (ctx, { organizationId, now }) => {
    const [maybeOrg, maybeState] = await Promise.all([
      ctx.db.get(organizationId).then(Option.fromNullOr),
      ctx.db
        .query("orgSessionSyncState")
        .withIndex("by_organization", (q) => q.eq("organizationId", organizationId))
        .unique()
        .then(Option.fromNullOr),
    ]);
    if (Option.isNone(maybeOrg) || Option.isNone(maybeState)) return;
    const maybeServer = Option.fromUndefinedOr(maybeOrg.value.convexServer);
    const maybeUrl = Option.flatMap(maybeServer, (server) => syncUrlForServer(server, Option.fromUndefinedOr(maybeState.value.syncUrlOverride)));
    const maybeOverrideOnly = Option.isSome(maybeUrl)
      ? maybeUrl
      : Option.flatMap(Option.fromUndefinedOr(maybeState.value.syncUrlOverride), (override) => syncUrlForServer({ url: override }, Option.some(override)));
    if (Option.isNone(maybeOverrideOnly)) return;
    const rows = await ctx.db
      .query("orgSessionSyncOutbox")
      .withIndex("by_organization_and_seq", (q) => q.eq("organizationId", organizationId))
      .take(OUTBOX_BATCH_SIZE);
    // Preserve strict head-of-line seq ordering: if the earliest entry is backing off, hold later entries behind it.
    const ready: typeof rows = [];
    for (const row of rows) {
      if (!isDue(row, now)) break;
      ready.push(row);
    }
    return {
      organizationName: maybeOrg.value.name,
      syncUrl: maybeOverrideOnly.value,
      sealedSyncSecret: maybeState.value.sealedSyncSecret,
      syncSecretKeyVersion: maybeState.value.syncSecretKeyVersion,
      entries: ready.map((row) => ({
        outboxId: row._id,
        seq: row.seq,
        attempts: row.attempts,
        nextAttemptAt: row.nextAttemptAt,
        event: row.event,
      })),
    };
  },
});

const sessionForUpsertAnswer = v.union(
  v.object({
    status: v.literal("live"),
    sessionId: v.id("sessions"),
    accountId: v.id("accounts"),
    deviceId: v.optional(v.id("linkedDevices")),
    deviceName: v.optional(v.string()),
    expiresAt: v.number(),
    sealedOrgMaster: v.string(),
    orgMasterKeyVersion: v.number(),
    passkeys: v.array(syncedPasskey),
  }),
  v.object({
    status: v.literal("revoked"),
    revokedAt: v.number(),
  }),
  v.object({
    status: v.literal("skip"),
  }),
);

export const readSessionForUpsert = internalQuery({
  args: { organizationId: v.id("organizations"), sessionId: v.id("sessions") },
  returns: sessionForUpsertAnswer,
  handler: async (ctx, { organizationId, sessionId }) => {
    const maybeSession = Option.fromNullOr(await ctx.db.get(sessionId));
    if (Option.isNone(maybeSession)) return { status: "revoked" as const, revokedAt: Date.now() };
    const session = maybeSession.value;
    if (!(await isLiveIn(ctx.db, session))) {
      return { status: "revoked" as const, revokedAt: Option.getOrElse(Option.fromUndefinedOr(session.revokedAt), () => Date.now()) };
    }
    const maybeMembership = await membershipIn(ctx.db, organizationId, session.accountId);
    if (Option.isNone(maybeMembership)) {
      return { status: "revoked" as const, revokedAt: Date.now() };
    }
    const maybeSealed = Option.all({
      sealedOrgMaster: Option.fromUndefinedOr(session.sealedOrgMaster),
      orgMasterKeyVersion: Option.fromUndefinedOr(session.orgMasterKeyVersion),
    });
    if (Option.isNone(maybeSealed)) return { status: "skip" as const };
    const maybeDeviceId = Option.fromUndefinedOr(session.deviceId);
    const [passkeys, maybeDevice] = await Promise.all([syncedPasskeysOf(ctx.db, session.accountId), documentOf(ctx.db, maybeDeviceId)]);
    return {
      status: "live" as const,
      sessionId: session._id,
      accountId: session.accountId,
      ...optionalField("deviceId", maybeDeviceId),
      ...optionalField("deviceName", syncedDeviceName(maybeDevice, session.accountId)),
      expiresAt: await exactEndOf(ctx.db, session),
      sealedOrgMaster: maybeSealed.value.sealedOrgMaster,
      orgMasterKeyVersion: maybeSealed.value.orgMasterKeyVersion,
      passkeys,
    };
  },
});

const passkeysForSyncAnswer = v.union(
  v.object({
    status: v.literal("sync"),
    passkeys: v.array(syncedPasskey),
  }),
  v.object({
    status: v.literal("skip"),
  }),
);

export const readPasskeysForSync = internalQuery({
  args: { organizationId: v.id("organizations"), accountId: v.id("accounts") },
  returns: passkeysForSyncAnswer,
  handler: async (ctx, { organizationId, accountId }) => {
    const maybeMembership = await membershipIn(ctx.db, organizationId, accountId);
    if (Option.isNone(maybeMembership)) return { status: "skip" as const };
    return {
      status: "sync" as const,
      passkeys: await syncedPasskeysOf(ctx.db, accountId),
    };
  },
});

const snapshotSessionRow = v.object({
  sessionId: v.id("sessions"),
  accountId: v.id("accounts"),
  deviceId: v.optional(v.id("linkedDevices")),
  deviceName: v.optional(v.string()),
  expiresAt: v.number(),
  sealedOrgMaster: v.string(),
  orgMasterKeyVersion: v.number(),
  passkeys: v.array(syncedPasskey),
});

type SnapshotSessionRow = Infer<typeof snapshotSessionRow>;

const snapshotTarget = { organizationId: v.id("organizations"), outboxId: v.id("orgSessionSyncOutbox") };

/** One step of preparing a snapshot to be sent (`queueSnapshotStep`). */
export const queueSnapshotRest = internalMutation({
  args: snapshotTarget,
  returns: v.union(v.literal("more"), v.literal("queued"), v.literal("gone")),
  handler: async (ctx, target) => await queueSnapshotStep(syncCtxOf(ctx), target),
});

/**
 * The sessions a prepared snapshot carries, read again as it is sent: each one still live, sendable, and of a member of
 * the organization. Up to `MOST_SESSIONS_A_SNAPSHOT_CARRIES` sessions and as many members, an index range each. `gone`
 * when the snapshot was sent meanwhile.
 */
export const readSnapshotSessions = internalQuery({
  args: snapshotTarget,
  returns: v.union(v.object({ status: v.literal("carries"), sessions: v.array(snapshotSessionRow) }), v.object({ status: v.literal("gone") })),
  handler: async (ctx, { organizationId, outboxId }) => {
    const maybeContents = pipe(
      Option.fromNullOr(await ctx.db.get(outboxId)),
      Option.filter((row) => row.organizationId === organizationId),
      Option.flatMap(({ event }) => (event.kind === "snapshot" ? Option.fromUndefinedOr(event.contents) : Option.none())),
    );
    if (Option.isNone(maybeContents)) return { status: "gone" as const };
    const memberships = new Map<Id<"accounts">, boolean>();
    const isMember = async (accountId: Id<"accounts">): Promise<boolean> => {
      const maybeKnown = Option.fromUndefinedOr(memberships.get(accountId));
      if (Option.isSome(maybeKnown)) return maybeKnown.value;
      const member = Option.isSome(await membershipIn(ctx.db, organizationId, accountId));
      memberships.set(accountId, member);
      return member;
    };
    const passkeysByAccount = new Map<Id<"accounts">, Array<SyncedPasskey>>();
    const passkeysFor = async (accountId: Id<"accounts">): Promise<Array<SyncedPasskey>> => {
      const maybeKnown = Option.fromUndefinedOr(passkeysByAccount.get(accountId));
      if (Option.isSome(maybeKnown)) return maybeKnown.value;
      const passkeys = await syncedPasskeysOf(ctx.db, accountId);
      passkeysByAccount.set(accountId, passkeys);
      return passkeys;
    };
    const devicesById = new Map<Id<"linkedDevices">, Option.Option<Doc<"linkedDevices">>>();
    const deviceFor = async (maybeDeviceId: Option.Option<Id<"linkedDevices">>): Promise<Option.Option<Doc<"linkedDevices">>> => {
      if (Option.isNone(maybeDeviceId)) return Option.none();
      const deviceId = maybeDeviceId.value;
      const maybeKnown = Option.fromUndefinedOr(devicesById.get(deviceId));
      if (Option.isSome(maybeKnown)) return maybeKnown.value;
      const maybeDevice = Option.fromNullOr(await ctx.db.get(deviceId));
      devicesById.set(deviceId, maybeDevice);
      return maybeDevice;
    };
    const sessions: Array<SnapshotSessionRow> = [];
    for (const sessionId of maybeContents.value.sessionIds) {
      const maybeSession = Option.fromNullOr(await ctx.db.get(sessionId));
      if (Option.isNone(maybeSession) || !(await isLiveIn(ctx.db, maybeSession.value))) continue;
      const session = maybeSession.value;
      const maybeSealed = Option.all({
        sealedOrgMaster: Option.fromUndefinedOr(session.sealedOrgMaster),
        orgMasterKeyVersion: Option.fromUndefinedOr(session.orgMasterKeyVersion),
      });
      if (Option.isNone(maybeSealed) || !(await isMember(session.accountId))) continue;
      const maybeDeviceId = Option.fromUndefinedOr(session.deviceId);
      const maybeDevice = await deviceFor(maybeDeviceId);
      sessions.push({
        sessionId: session._id,
        accountId: session.accountId,
        ...optionalField("deviceId", maybeDeviceId),
        ...optionalField("deviceName", syncedDeviceName(maybeDevice, session.accountId)),
        expiresAt: await exactEndOf(ctx.db, session),
        sealedOrgMaster: maybeSealed.value.sealedOrgMaster,
        orgMasterKeyVersion: maybeSealed.value.orgMasterKeyVersion,
        passkeys: await passkeysFor(session.accountId),
      });
    }
    return { status: "carries" as const, sessions };
  },
});

/**
 * Prepares the snapshot at `outboxId` to be sent, a transaction a step, so a delivery that stops part-way leaves the rest
 * to the next one, then reads the sessions it carries. None when it was sent meanwhile.
 */
async function sessionsOfSnapshot(
  ctx: ActionCtx,
  target: { readonly organizationId: Id<"organizations">; readonly outboxId: Id<"orgSessionSyncOutbox"> },
): Promise<Option.Option<ReadonlyArray<SnapshotSessionRow>>> {
  let queuing = await ctx.runMutation(internal.sessionSync.queueSnapshotRest, target);
  while (queuing === "more") queuing = await ctx.runMutation(internal.sessionSync.queueSnapshotRest, target);
  if (queuing === "gone") return Option.none();
  const read = await ctx.runQuery(internal.sessionSync.readSnapshotSessions, target);
  return read.status === "carries" ? Option.some(read.sessions) : Option.none();
}

export const markOutboxDelivered = internalMutation({
  args: {
    organizationId: v.id("organizations"),
    outboxId: v.id("orgSessionSyncOutbox"),
    seq: v.number(),
    deliveredAt: v.number(),
    confirmed: v.optional(v.boolean()),
  },
  returns: v.null(),
  handler: async (ctx, { organizationId, outboxId, seq, deliveredAt, ...asked }) => {
    if (Option.isSome(Option.fromNullOr(await ctx.db.get(outboxId)))) {
      await ctx.db.delete(outboxId);
    }
    const maybeState = await syncStateOf(ctx.db, organizationId);
    if (Option.isSome(maybeState)) {
      const state = maybeState.value;
      const confirmed = Option.getOrElse(Option.fromUndefinedOr(asked.confirmed), () => true);
      // The delivery under way goes on, so it isn't taken as lost. One that another delivery already ended stays ended.
      const maybeDelivery = pipe(
        Option.fromUndefinedOr(state.delivery),
        Option.filter(({ kind }) => kind === "due"),
        Option.map(() => ({ kind: "due" as const, at: Date.now() })),
      );
      if (confirmed) {
        await ctx.db.patch(state._id, {
          lastConfirmedSeq: Math.max(state.lastConfirmedSeq, seq),
          lastConfirmedSyncAt: Math.max(
            Option.getOrElse(Option.fromUndefinedOr(state.lastConfirmedSyncAt), () => 0),
            deliveredAt,
          ),
          ...optionalField("delivery", maybeDelivery),
        });
      } else if (Option.isSome(maybeDelivery)) {
        await ctx.db.patch(state._id, { delivery: maybeDelivery.value });
      }
    }
  },
});

/**
 * Ends a delivery that pushed every message it read, or found none due: in one transaction, it starts the next delivery
 * when a message waits that is due (one queued while this one ran, which started nothing), records the retry when the
 * first message is backing off, and records the organization idle when nothing waits, so the next message starts a
 * delivery itself (`settleDelivery`). A message queued before this transaction is read by it; one queued after it finds
 * either a delivery started or the organization idle. When another delivery already recorded the organization idle,
 * this one leaves it.
 */
export const finishDelivery = internalMutation({
  args: { organizationId: v.id("organizations") },
  returns: v.null(),
  handler: async (ctx, { organizationId }) => {
    const maybeState = await syncStateOf(ctx.db, organizationId);
    if (Option.isNone(maybeState)) return;
    if (Option.exists(Option.fromUndefinedOr(maybeState.value.delivery), ({ kind }) => kind === "idle")) return;
    await settleDelivery(syncCtxOf(ctx), maybeState.value, Date.now());
  },
});

export const markOutboxFailed = internalMutation({
  args: {
    organizationId: v.id("organizations"),
    outboxId: v.id("orgSessionSyncOutbox"),
    now: v.number(),
  },
  returns: v.null(),
  handler: async (ctx, { organizationId, outboxId, now }) => {
    const maybeRow = Option.fromNullOr(await ctx.db.get(outboxId));
    if (Option.isNone(maybeRow)) return;
    const attempts = maybeRow.value.attempts + 1;
    const nextAttemptAt = now + backoffMs(attempts);
    await ctx.db.patch(outboxId, { attempts, nextAttemptAt });
    await ctx.scheduler.runAt(nextAttemptAt, internal.sessionSync.drainOrganization, { organizationId });
    // The retry is the delivery now: until a minute past its time it is not taken as lost.
    const maybeState = await syncStateOf(ctx.db, organizationId);
    if (Option.isSome(maybeState)) await ctx.db.patch(maybeState.value._id, { delivery: { kind: "due", at: nextAttemptAt } });
  },
});

async function deriveWireSession(input: {
  readonly organizationName: string;
  readonly sessionId: Id<"sessions">;
  readonly accountId: Id<"accounts">;
  readonly maybeDeviceId: Option.Option<Id<"linkedDevices">>;
  readonly maybeDeviceName: Option.Option<string>;
  readonly expiresAt: number;
  readonly sealedOrgMaster: string;
  readonly orgMasterKeyVersion: number;
  readonly passkeys: ReadonlyArray<SyncedPasskey>;
}): Promise<Option.Option<SyncedSessionWire>> {
  const opened = await Effect.runPromise(Effect.result(openWithDeploymentKey({ sealed: input.sealedOrgMaster, keyVersion: input.orgMasterKeyVersion })));
  if (Result.isFailure(opened)) return Option.none();
  const orgTokenHash = await orgSessionTokenHashFromMaster(opened.success, input.organizationName);
  return Option.some({
    sessionId: input.sessionId,
    accountId: input.accountId,
    orgTokenHash,
    maybeDeviceId: input.maybeDeviceId,
    maybeDeviceName: input.maybeDeviceName,
    expiresAt: input.expiresAt,
    passkeys: input.passkeys,
  });
}

type PushOutcome = { readonly kind: "delivered" } | { readonly kind: "httpError"; readonly status: number } | { readonly kind: "networkError" };

async function sendSignedPush(input: {
  readonly syncUrl: string;
  readonly sentAt: number;
  readonly signature: string;
  readonly rawBody: string;
}): Promise<PushOutcome> {
  try {
    const response = await fetch(input.syncUrl, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(PUSH_TIMEOUT_MS),
      headers: {
        "content-type": "application/json",
        [SESSION_SYNC_TIMESTAMP_HEADER]: String(input.sentAt),
        [SESSION_SYNC_SIGNATURE_HEADER]: input.signature,
      },
      body: input.rawBody,
    });
    return response.ok ? { kind: "delivered" } : { kind: "httpError", status: response.status };
  } catch {
    return { kind: "networkError" };
  }
}

/**
 * Delivers one organization's outbox in strict monotonic `seq` order, up to `OUTBOX_BATCH_SIZE` messages, and ends with
 * `finishDelivery`, which starts the next delivery while a message waits. So delivery goes on until the outbox is empty
 * or a push fails; then the retry `markOutboxFailed` schedules goes on from there.
 */
export const drainOrganization = internalAction({
  args: { organizationId: v.id("organizations") },
  returns: v.object({ delivered: v.number(), failed: v.boolean() }),
  handler: async (ctx, { organizationId }): Promise<{ delivered: number; failed: boolean }> => {
    const now = Date.now();
    const maybeBatch = Option.fromNullOr(await ctx.runQuery(internal.sessionSync.readPendingOutbox, { organizationId, now }));
    if (Option.isNone(maybeBatch)) {
      return { delivered: 0, failed: false };
    }
    const batch = maybeBatch.value;
    const maybeFirst = Arr.head(batch.entries);
    if (Option.isNone(maybeFirst)) {
      await ctx.runMutation(internal.sessionSync.finishDelivery, { organizationId });
      return { delivered: 0, failed: false };
    }
    const openedSecret = await Effect.runPromise(
      Effect.result(openWithDeploymentKey({ sealed: batch.sealedSyncSecret, keyVersion: batch.syncSecretKeyVersion })),
    );
    if (Result.isFailure(openedSecret)) {
      await ctx.runMutation(internal.sessionSync.markOutboxFailed, { organizationId, outboxId: maybeFirst.value.outboxId, now: Date.now() });
      return { delivered: 0, failed: true };
    }
    const syncSecret = openedSecret.success;
    let delivered = 0;

    for (const entry of batch.entries) {
      let maybeWireEvent: Option.Option<PushEventWire> = Option.none();
      if (entry.event.kind === "upsert") {
        const read = await ctx.runQuery(internal.sessionSync.readSessionForUpsert, { organizationId, sessionId: entry.event.sessionId });
        if (read.status === "skip") {
          await ctx.runMutation(internal.sessionSync.markOutboxDelivered, {
            organizationId,
            outboxId: entry.outboxId,
            seq: entry.seq,
            deliveredAt: Date.now(),
          });
          delivered += 1;
          continue;
        }
        if (read.status === "revoked") {
          maybeWireEvent = Option.some({ kind: "revoke", sessionId: entry.event.sessionId, revokedAt: read.revokedAt });
        } else {
          const maybeWire = await deriveWireSession({
            organizationName: batch.organizationName,
            sessionId: read.sessionId,
            accountId: read.accountId,
            maybeDeviceId: Option.fromUndefinedOr(read.deviceId),
            maybeDeviceName: Option.fromUndefinedOr(read.deviceName),
            expiresAt: read.expiresAt,
            sealedOrgMaster: read.sealedOrgMaster,
            orgMasterKeyVersion: read.orgMasterKeyVersion,
            passkeys: read.passkeys,
          });
          if (Option.isNone(maybeWire)) {
            await ctx.runMutation(internal.sessionSync.markOutboxDelivered, {
              organizationId,
              outboxId: entry.outboxId,
              seq: entry.seq,
              deliveredAt: Date.now(),
            });
            delivered += 1;
            continue;
          }
          maybeWireEvent = Option.some({ kind: "upsert", session: maybeWire.value });
        }
      } else if (entry.event.kind === "revoke") {
        maybeWireEvent = Option.some({ kind: "revoke", sessionId: entry.event.sessionId, revokedAt: entry.event.revokedAt });
      } else if (entry.event.kind === "revokeAccount") {
        maybeWireEvent = Option.some({ kind: "revokeAccount", accountId: entry.event.accountId, revokedAt: entry.event.revokedAt });
      } else if (entry.event.kind === "heartbeat") {
        maybeWireEvent = Option.some({ kind: "heartbeat" });
      } else if (entry.event.kind === "snapshot") {
        const maybeRows = await sessionsOfSnapshot(ctx, { organizationId, outboxId: entry.outboxId });
        if (Option.isNone(maybeRows)) continue;
        const sessions: Array<SyncedSessionWire> = [];
        for (const row of maybeRows.value) {
          const maybeWire = await deriveWireSession({
            organizationName: batch.organizationName,
            sessionId: row.sessionId,
            accountId: row.accountId,
            maybeDeviceId: Option.fromUndefinedOr(row.deviceId),
            maybeDeviceName: Option.fromUndefinedOr(row.deviceName),
            expiresAt: row.expiresAt,
            sealedOrgMaster: row.sealedOrgMaster,
            orgMasterKeyVersion: row.orgMasterKeyVersion,
            passkeys: row.passkeys,
          });
          if (Option.isSome(maybeWire)) sessions.push(maybeWire.value);
        }
        maybeWireEvent = Option.some({ kind: "snapshot", sessions });
      } else if (entry.event.kind === "syncPasskeys") {
        const read = await ctx.runQuery(internal.sessionSync.readPasskeysForSync, { organizationId, accountId: entry.event.accountId });
        if (read.status === "skip") {
          await ctx.runMutation(internal.sessionSync.markOutboxDelivered, {
            organizationId,
            outboxId: entry.outboxId,
            seq: entry.seq,
            deliveredAt: Date.now(),
            confirmed: false,
          });
          continue;
        }
        maybeWireEvent = Option.some({ kind: "syncPasskeys", accountId: entry.event.accountId, passkeys: read.passkeys });
      }

      if (Option.isNone(maybeWireEvent)) continue;

      const sentAt = Date.now();
      const rawBody = JSON.stringify({
        organization: batch.organizationName,
        seq: entry.seq,
        sentAt,
        event: encodeWireEvent(maybeWireEvent.value),
      });
      const signature = await signSessionSyncPush({ secret: syncSecret, timestamp: sentAt, rawBody });
      const outcome = await sendSignedPush({ syncUrl: batch.syncUrl, sentAt, signature, rawBody });

      if (outcome.kind !== "delivered") {
        // Older organizations (jive-abstract-organization < 0.97.0) reject `syncPasskeys` with HTTP 400.
        // Drop the unsupported event without advancing confirmation timestamps so the outbox keeps draining.
        if (maybeWireEvent.value.kind === "syncPasskeys" && outcome.kind === "httpError" && outcome.status === 400) {
          await ctx.runMutation(internal.sessionSync.markOutboxDelivered, {
            organizationId,
            outboxId: entry.outboxId,
            seq: entry.seq,
            deliveredAt: Date.now(),
            confirmed: false,
          });
          continue;
        }
        await ctx.runMutation(internal.sessionSync.markOutboxFailed, { organizationId, outboxId: entry.outboxId, now: Date.now() });
        return { delivered, failed: true };
      }

      await ctx.runMutation(internal.sessionSync.markOutboxDelivered, {
        organizationId,
        outboxId: entry.outboxId,
        seq: entry.seq,
        deliveredAt: Date.now(),
      });
      delivered += 1;
    }

    // What was queued after the batch was read, the rest of a snapshot included, is delivered next.
    await ctx.runMutation(internal.sessionSync.finishDelivery, { organizationId });
    return { delivered, failed: false };
  },
});

/**
 * Queues a heartbeat for each idle organization whose last confirmed push is older than 2 minutes, so its server, which
 * refuses every session after 5 minutes without a push, keeps accepting them. An organization with messages waiting is
 * pushed those instead and isn't read, however long it has been out of reach; nor is one that never confirmed a push,
 * such as one whose first deploy is still to come. A state from before 0.81.0, which records no delivery, is read too and
 * treated as idle; a stale one gets its heartbeat, and each is recorded, so none is read again. A run that reads
 * `MOST_ORGANIZATIONS_A_JOB_READS` of either kind starts another for the rest, which no longer finds the ones it handled.
 * Answers how many this run queued.
 */
export const enqueueHeartbeats = internalMutation({
  args: {},
  returns: v.number(),
  handler: async (ctx) => {
    const now = Date.now();
    const staleBefore = now - HEARTBEAT_INTERVAL_MS;
    // Lower bound 0 skips organizations with unset `lastConfirmedSyncAt` (e.g. deferred initial sync awaiting first deploy).
    const idle = await ctx.db
      .query("orgSessionSyncState")
      .withIndex("by_delivery_and_last_confirmed_sync_at", (q) =>
        q.eq("delivery.kind", "idle").gte("lastConfirmedSyncAt", 0).lt("lastConfirmedSyncAt", staleBefore),
      )
      .take(MOST_ORGANIZATIONS_A_JOB_READS);
    const unrecorded = await ctx.db
      .query("orgSessionSyncState")
      .withIndex("by_delivery_and_last_confirmed_sync_at", (q) => q.lt("delivery.kind", NO_DELIVERY_RECORDED_BELOW))
      .take(MOST_ORGANIZATIONS_A_JOB_READS);
    let queued = 0;
    for (const state of idle) if (await enqueueHeartbeat(syncCtxOf(ctx), state, now)) queued += 1;
    for (const state of unrecorded) {
      if (Option.exists(Option.fromUndefinedOr(state.lastConfirmedSyncAt), (at) => at < staleBefore)) {
        if (await enqueueHeartbeat(syncCtxOf(ctx), state, now)) queued += 1;
      } else {
        await settleDelivery(syncCtxOf(ctx), state, now);
      }
    }
    if (idle.length === MOST_ORGANIZATIONS_A_JOB_READS || unrecorded.length === MOST_ORGANIZATIONS_A_JOB_READS) {
      await ctx.scheduler.runAfter(0, internal.sessionSync.enqueueHeartbeats, {});
    }
    return queued;
  },
});

/**
 * Starts a delivery for each organization whose delivery has gone `DELIVERY_IS_LOST_AFTER_MS` without starting, delivering
 * a message or being retried, taking it as lost: one whose action failed, or whose retry never ran. An organization out
 * of reach whose retries go on isn't read, so it keeps its backoff and no number of them holds another back. A state from
 * before 0.81.0, which records no delivery, is settled the same way, so a message waiting there is delivered, and each is
 * recorded, so none is read again. A run that reads `MOST_ORGANIZATIONS_A_JOB_READS` of either kind starts another for
 * the rest, which no longer finds the ones it handled. Answers how many this run read.
 */
export const resumeStalledDeliveries = internalMutation({
  args: {},
  returns: v.number(),
  handler: async (ctx) => {
    const now = Date.now();
    const stalled = await ctx.db
      .query("orgSessionSyncState")
      .withIndex("by_delivery_and_due_at", (q) => q.eq("delivery.kind", "due").lte("delivery.at", now - DELIVERY_IS_LOST_AFTER_MS))
      .take(MOST_ORGANIZATIONS_A_JOB_READS);
    const unrecorded = await ctx.db
      .query("orgSessionSyncState")
      .withIndex("by_delivery_and_due_at", (q) => q.lt("delivery.kind", NO_DELIVERY_RECORDED_BELOW))
      .take(MOST_ORGANIZATIONS_A_JOB_READS);
    for (const state of [...stalled, ...unrecorded]) await settleDelivery(syncCtxOf(ctx), state, now);
    if (stalled.length === MOST_ORGANIZATIONS_A_JOB_READS || unrecorded.length === MOST_ORGANIZATIONS_A_JOB_READS) {
      await ctx.scheduler.runAfter(0, internal.sessionSync.resumeStalledDeliveries, {});
    }
    return stalled.length + unrecorded.length;
  },
});
