import type { Scheduler } from "convex/server";
import { Option } from "effect";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import type { DatabaseWriter } from "../_generated/server";

/**
 * Transactional outbox helpers for pushing session lifecycle events from `@jive-sh/server` to organizations.
 *
 * `@jive-sh/server` owns identity (`sessions`) and organization membership (`organizationMemberships`). Every fan-out
 * reads `organizationMemberships` directly with indexed, bounded queries (never unbounded `.collect()` and never a
 * separate org-driven subscription table). Payloads pushed by `convex/sessionSync.ts` never include `role`, resource
 * permissions, or the raw `sessionToken`.
 */

/** Coarse renewal threshold: sync updated `expiresAt` to organizations at most once every 6 hours per session. */
export const COARSE_RENEWAL_SYNC_MS = 6 * 60 * 60 * 1000;

/** Upper bound on memberships / sessions scanned per mutation fan-out (zero unbounded `.collect()`). */
export const MAX_FANOUT_ITEMS = 100;

export type SessionSyncOutboxEvent =
  | { readonly kind: "upsert"; readonly sessionId: Id<"sessions"> }
  | { readonly kind: "revoke"; readonly sessionId: Id<"sessions">; readonly revokedAt: number }
  | { readonly kind: "revokeAccount"; readonly accountId: Id<"accounts">; readonly revokedAt: number }
  | { readonly kind: "heartbeat" }
  | { readonly kind: "snapshot" };

export interface SessionSyncMutationCtx {
  readonly db: DatabaseWriter;
  readonly maybeScheduler: Option.Option<Scheduler>;
}

/** Wraps a Convex mutation context into a `SessionSyncMutationCtx`. */
export const syncCtxOf = (ctx: { readonly db: DatabaseWriter; readonly scheduler: Scheduler }): SessionSyncMutationCtx => ({
  db: ctx.db,
  maybeScheduler: Option.some(ctx.scheduler),
});

/** Whether a session's renewed expiry moved far enough past the last synced expiry to warrant a coarse sync upsert. */
export function needsCoarseRenewalSync(session: Pick<Doc<"sessions">, "lastSyncedExpiresAt">, nextExpiresAt: number): boolean {
  const lastSynced = Option.getOrElse(Option.fromUndefinedOr(session.lastSyncedExpiresAt), () => 0);
  return nextExpiresAt - lastSynced >= COARSE_RENEWAL_SYNC_MS;
}

/** Enqueues one ordered event for `organizationId` when that organization has session sync configured, and schedules immediate drain. */
export async function enqueueOutboxEvent(ctx: SessionSyncMutationCtx, organizationId: Id<"organizations">, event: SessionSyncOutboxEvent): Promise<boolean> {
  const maybeState = Option.fromNullOr(
    await ctx.db
      .query("orgSessionSyncState")
      .withIndex("by_organization", (q) => q.eq("organizationId", organizationId))
      .unique(),
  );
  if (Option.isNone(maybeState)) return false;
  const state = maybeState.value;
  const seq = state.nextSeq;
  const now = Date.now();
  const maybeExistingPending = Option.fromNullOr(
    await ctx.db
      .query("orgSessionSyncOutbox")
      .withIndex("by_organization_and_seq", (q) => q.eq("organizationId", organizationId))
      .first(),
  );
  await ctx.db.patch(state._id, { nextSeq: seq + 1 });
  await ctx.db.insert("orgSessionSyncOutbox", {
    organizationId,
    seq,
    event,
    attempts: 0,
    nextAttemptAt: now,
    createdAt: now,
  });
  if (Option.isSome(ctx.maybeScheduler) && Option.isNone(maybeExistingPending)) {
    await ctx.maybeScheduler.value.runAfter(0, internal.sessionSync.drainOrganization, { organizationId });
  }
  return true;
}

/** Enqueues a session `upsert` for every organization the account belongs to via `organizationMemberships`. */
export async function enqueueAccountSessionUpsert(
  ctx: SessionSyncMutationCtx,
  input: { readonly accountId: Id<"accounts">; readonly sessionId: Id<"sessions"> },
): Promise<number> {
  const memberships = await ctx.db
    .query("organizationMemberships")
    .withIndex("by_account", (q) => q.eq("accountId", input.accountId))
    .take(MAX_FANOUT_ITEMS);
  let queued = 0;
  for (const membership of memberships) {
    if (await enqueueOutboxEvent(ctx, membership.organizationId, { kind: "upsert", sessionId: input.sessionId })) {
      queued += 1;
    }
  }
  return queued;
}

/** Enqueues a session `revoke` for every organization the account belongs to via `organizationMemberships`. */
export async function enqueueAccountSessionRevoke(
  ctx: SessionSyncMutationCtx,
  input: { readonly accountId: Id<"accounts">; readonly sessionId: Id<"sessions">; readonly revokedAt: number },
): Promise<number> {
  return await enqueueAccountSessionsRevoke(ctx, {
    accountId: input.accountId,
    sessionIds: [input.sessionId],
    revokedAt: input.revokedAt,
  });
}

/** Enqueues `revoke` for multiple sessions of one account, reading its memberships once. */
export async function enqueueAccountSessionsRevoke(
  ctx: SessionSyncMutationCtx,
  input: {
    readonly accountId: Id<"accounts">;
    readonly sessionIds: ReadonlyArray<Id<"sessions">>;
    readonly revokedAt: number;
  },
): Promise<number> {
  if (input.sessionIds.length === 0) return 0;
  const memberships = await ctx.db
    .query("organizationMemberships")
    .withIndex("by_account", (q) => q.eq("accountId", input.accountId))
    .take(MAX_FANOUT_ITEMS);
  if (memberships.length === 0) return 0;
  let queued = 0;
  for (const membership of memberships) {
    for (const sessionId of input.sessionIds) {
      if (await enqueueOutboxEvent(ctx, membership.organizationId, { kind: "revoke", sessionId, revokedAt: input.revokedAt })) {
        queued += 1;
      }
    }
  }
  return queued;
}

/** Enqueues `upsert` for every live session of `accountId` when the account is added to `organizationId`. */
export async function enqueueMemberAdded(
  ctx: SessionSyncMutationCtx,
  input: { readonly organizationId: Id<"organizations">; readonly accountId: Id<"accounts"> },
): Promise<number> {
  const now = Date.now();
  const unexpired = await ctx.db
    .query("sessions")
    .withIndex("by_account_and_expiry", (q) => q.eq("accountId", input.accountId).gt("expiresAt", now))
    .take(MAX_FANOUT_ITEMS);
  let queued = 0;
  for (const session of unexpired) {
    if (Option.isSome(Option.fromUndefinedOr(session.revokedAt))) continue;
    if (await enqueueOutboxEvent(ctx, input.organizationId, { kind: "upsert", sessionId: session._id })) {
      queued += 1;
    }
  }
  return queued;
}

/** Enqueues `revokeAccount` when an account is removed from `organizationId`. */
export async function enqueueMemberRemoved(
  ctx: SessionSyncMutationCtx,
  input: { readonly organizationId: Id<"organizations">; readonly accountId: Id<"accounts">; readonly revokedAt: number },
): Promise<boolean> {
  return await enqueueOutboxEvent(ctx, input.organizationId, {
    kind: "revokeAccount",
    accountId: input.accountId,
    revokedAt: input.revokedAt,
  });
}
