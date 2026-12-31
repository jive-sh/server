import type { Scheduler } from "convex/server";
import { ConvexError } from "convex/values";
import { Option } from "effect";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import type { DatabaseReader, DatabaseWriter } from "../_generated/server";
import { hasLiveSession, liveSessionsOfAccount } from "./sessions";

/**
 * Transactional outbox helpers for pushing session lifecycle events from `@jive-sh/server` to organizations.
 *
 * `@jive-sh/server` owns identity (`sessions`) and organization membership (`organizationMemberships`). Every fan-out
 * reads `organizationMemberships` directly with indexed queries, in the transaction that changes the session (never a
 * separate org-driven subscription table). A sign-out tells every organization the account is in, or is refused whole
 * and ends nothing. Payloads pushed by `convex/sessionSync.ts` never include `role`, resource permissions, or the raw
 * `sessionToken`.
 */

/** Coarse renewal threshold: sync updated `expiresAt` to organizations at most once every 6 hours per session. */
export const COARSE_RENEWAL_SYNC_MS = 6 * 60 * 60 * 1000;

/**
 * The most organizations one transaction tells of a session. Telling one takes up to three of the 4,096 index ranges a
 * Convex transaction may read (its sync state, the head of its outbox, and the update of its state) and schedules at most
 * one of the 1,000 functions a mutation may. A call that tells them twice, renewing the caller's session and ending
 * another, uses at most 3,072 of the reads, which leaves a quarter of them to the rest of the call.
 */
export const MOST_ORGANIZATIONS_TOLD = 512;

/**
 * The most messages one transaction adds to organizations' outboxes: half of the 16,000 documents a Convex transaction
 * may write, which leaves the other half to the sessions it ends and the rest of the call.
 */
export const MOST_MESSAGES_WRITTEN = 8000;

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

type SyncState = Doc<"orgSessionSyncState">;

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

/** The organization's session sync state; none when its session sync isn't configured. */
const syncStateOf = async (db: DatabaseReader, organizationId: Id<"organizations">): Promise<Option.Option<SyncState>> =>
  Option.fromNullOr(
    await db
      .query("orgSessionSyncState")
      .withIndex("by_organization", (q) => q.eq("organizationId", organizationId))
      .unique(),
  );

/**
 * Appends the events to the organization's outbox in their order, and schedules an immediate drain when nothing was
 * waiting there. `state` must be the organization's state as this transaction last wrote it.
 */
async function appendToOutbox(ctx: SessionSyncMutationCtx, state: SyncState, events: ReadonlyArray<SessionSyncOutboxEvent>): Promise<void> {
  const { organizationId, nextSeq } = state;
  const now = Date.now();
  const maybeWaiting = Option.fromNullOr(
    await ctx.db
      .query("orgSessionSyncOutbox")
      .withIndex("by_organization_and_seq", (q) => q.eq("organizationId", organizationId))
      .first(),
  );
  await ctx.db.patch(state._id, { nextSeq: nextSeq + events.length });
  for (const [offset, event] of events.entries()) {
    await ctx.db.insert("orgSessionSyncOutbox", { organizationId, seq: nextSeq + offset, event, attempts: 0, nextAttemptAt: now, createdAt: now });
  }
  if (Option.isSome(ctx.maybeScheduler) && Option.isNone(maybeWaiting)) {
    await ctx.maybeScheduler.value.runAfter(0, internal.sessionSync.drainOrganization, { organizationId });
  }
}

/** Enqueues one ordered event for `organizationId` when that organization has session sync configured, and schedules immediate drain. */
export async function enqueueOutboxEvent(ctx: SessionSyncMutationCtx, organizationId: Id<"organizations">, event: SessionSyncOutboxEvent): Promise<boolean> {
  const maybeState = await syncStateOf(ctx.db, organizationId);
  if (Option.isSome(maybeState)) await appendToOutbox(ctx, maybeState.value, [event]);
  return Option.isSome(maybeState);
}

/** The account's memberships, up to one more than `MOST_ORGANIZATIONS_TOLD`, so a caller sees when there are more. */
const membershipsToTell = (db: DatabaseReader, accountId: Id<"accounts">): Promise<ReadonlyArray<Doc<"organizationMemberships">>> =>
  db
    .query("organizationMemberships")
    .withIndex("by_account", (q) => q.eq("accountId", accountId))
    .take(MOST_ORGANIZATIONS_TOLD + 1);

/** The sync state of each of these memberships' organizations that has session sync configured, each once. */
async function configuredStatesOf(db: DatabaseReader, memberships: ReadonlyArray<Doc<"organizationMemberships">>): Promise<ReadonlyArray<SyncState>> {
  const states = new Map<Id<"organizations">, SyncState>();
  for (const { organizationId } of memberships) {
    if (states.has(organizationId)) continue;
    const maybeState = await syncStateOf(db, organizationId);
    if (Option.isSome(maybeState)) states.set(organizationId, maybeState.value);
  }
  return [...states.values()];
}

/**
 * Enqueues a session `upsert` for every organization the account belongs to via `organizationMemberships`. An account in
 * more than `MOST_ORGANIZATIONS_TOLD` tells the first of them only, and is never refused for it: this runs when a
 * session opens or is renewed, and an organization that isn't told of a session, or of its renewal, refuses it.
 */
export async function enqueueAccountSessionUpsert(
  ctx: SessionSyncMutationCtx,
  input: { readonly accountId: Id<"accounts">; readonly sessionId: Id<"sessions"> },
): Promise<number> {
  const memberships = await membershipsToTell(ctx.db, input.accountId);
  const told = await configuredStatesOf(ctx.db, memberships.slice(0, MOST_ORGANIZATIONS_TOLD));
  for (const state of told) await appendToOutbox(ctx, state, [{ kind: "upsert", sessionId: input.sessionId }]);
  return told.length;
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

/** The refusal of an end of sessions whose account is in more organizations than one transaction tells. */
const inTooManyOrganizations = () =>
  new ConvexError(`This account is in more than ${MOST_ORGANIZATIONS_TOLD} organizations, too many to tell at once that a session ended, so nothing was done.`);

/** The refusal of an end of sessions that would take more messages than one transaction writes. */
const tooManyMessages = (input: { readonly sessions: number; readonly messages: number; readonly organizations: number }) =>
  new ConvexError(
    `Ending ${input.sessions} sessions would take ${input.messages} messages to ${input.organizations} organizations, more than the ${MOST_MESSAGES_WRITTEN} one transaction can write, so nothing was done.`,
  );

/**
 * Tells every organization the account is in that these sessions ended, and answers how many messages that took. Call
 * it after revoking them, in the same transaction. When the account has no live session left, each organization gets
 * one `revokeAccount`, which withdraws every session of the account there as these `revoke`s would; otherwise one
 * `revoke` a session. An account in more than `MOST_ORGANIZATIONS_TOLD` organizations, or an end that would take more
 * than `MOST_MESSAGES_WRITTEN` messages, is refused, so the transaction fails and ends nothing.
 */
export async function enqueueAccountSessionsRevoke(
  ctx: SessionSyncMutationCtx,
  input: {
    readonly accountId: Id<"accounts">;
    readonly sessionIds: ReadonlyArray<Id<"sessions">>;
    readonly revokedAt: number;
  },
): Promise<number> {
  const { accountId, sessionIds, revokedAt } = input;
  if (sessionIds.length === 0) return 0;
  const memberships = await membershipsToTell(ctx.db, accountId);
  if (memberships.length > MOST_ORGANIZATIONS_TOLD) throw inTooManyOrganizations();
  const told = await configuredStatesOf(ctx.db, memberships);
  if (told.length === 0) return 0;
  const events: ReadonlyArray<SessionSyncOutboxEvent> = (await hasLiveSession(ctx.db, accountId))
    ? sessionIds.map((sessionId): SessionSyncOutboxEvent => ({ kind: "revoke", sessionId, revokedAt }))
    : [{ kind: "revokeAccount", accountId, revokedAt }];
  const messages = told.length * events.length;
  if (messages > MOST_MESSAGES_WRITTEN) throw tooManyMessages({ sessions: sessionIds.length, messages, organizations: told.length });
  for (const state of told) await appendToOutbox(ctx, state, events);
  return messages;
}

/**
 * Enqueues `upsert` for every live session of `accountId` when the account is added to `organizationId`. An account with
 * more than 8,000 live sessions is refused (`liveSessionsOfAccount`), so the membership isn't added.
 */
export async function enqueueMemberAdded(
  ctx: SessionSyncMutationCtx,
  input: { readonly organizationId: Id<"organizations">; readonly accountId: Id<"accounts"> },
): Promise<number> {
  const maybeState = await syncStateOf(ctx.db, input.organizationId);
  if (Option.isNone(maybeState)) return 0;
  const live = await liveSessionsOfAccount(ctx.db, input.accountId);
  const upserts = live.map((session): SessionSyncOutboxEvent => ({ kind: "upsert", sessionId: session._id }));
  if (upserts.length > 0) await appendToOutbox(ctx, maybeState.value, upserts);
  return upserts.length;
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
