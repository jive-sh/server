import type { Scheduler } from "convex/server";
import { ConvexError } from "convex/values";
import { Array as Arr, Option } from "effect";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import type { DatabaseReader, DatabaseWriter } from "../_generated/server";
import { hasLiveSession, liveSessionsOfAccount, liveSessionsOfAccountAfter, type LiveSessionPosition } from "./sessions";
import type { SessionSyncDelivery, SnapshotWalkPosition } from "./sessionSyncValues";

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
 * Convex transaction may read (its sync state, the head of its outbox for a state from before 0.81.0 that records no
 * delivery, and the update of its state) and schedules at most one of the 1,000 functions a mutation may. A call that
 * tells them twice, renewing the caller's session and ending another, uses at most 3,072 of the reads, which leaves a
 * quarter of them to the rest of the call.
 */
export const MOST_ORGANIZATIONS_TOLD = 512;

/**
 * How long a delivery may go without starting, delivering a message or being retried before it is taken as lost and
 * another is started (`sessionSync:resumeStalledDeliveries`). A delivery under way delivers a message every few seconds,
 * since a push waits at most 1.5 seconds for its answer, and a retry runs at the time recorded for it. Only queuing the
 * rest of a snapshot of an organization with tens of thousands of members can take longer, and then a second delivery
 * may join the first; the organization ignores a `seq` it has applied.
 */
export const DELIVERY_IS_LOST_AFTER_MS = 60_000;

/**
 * The most organizations one run of a session sync job reads of each kind it reads (`sessionSync:enqueueHeartbeats`,
 * `sessionSync:resumeStalledDeliveries`): those it is for, and those from before 0.81.0 that record no delivery. A run
 * that reads as many of either starts another for the rest. Each organization takes up to three of the 4,096 index ranges
 * a transaction may read and schedules at most one of the 1,000 functions a mutation may, so a run of 500 stays within both.
 */
export const MOST_ORGANIZATIONS_A_JOB_READS = 250;

/**
 * The bound below which an index whose first field is `delivery.kind` holds exactly the sync states that record no
 * delivery, those from before 0.81.0: `q.lt("delivery.kind", NO_DELIVERY_RECORDED_BELOW)`. Convex orders a missing
 * field before every string (`compareValues` in `convex/values`), and `due` sorts before `idle`, the only other kind.
 */
export const NO_DELIVERY_RECORDED_BELOW = "due" satisfies SessionSyncDelivery["kind"];

/**
 * The most messages one transaction adds to organizations' outboxes: half of the 16,000 documents a Convex transaction
 * may write, which leaves the other half to the sessions it ends and the rest of the call.
 */
export const MOST_MESSAGES_WRITTEN = 8000;

/**
 * The most sessions one snapshot carries, and the most one step of queuing the rest behind it reads. The organization
 * applies a snapshot in one transaction that reads two index ranges and writes one document a session (`_applyEvent` in
 * jive-abstract-organization) before it answers, and a push waits 1.5 seconds for its answer (`PUSH_TIMEOUT_MS`), so a
 * snapshot is kept small: 250 sessions take 500 of the 4,096 index ranges Convex allows and about 60 KB of the 2 MiB a
 * push may hold.
 */
export const MOST_SESSIONS_A_SNAPSHOT_CARRIES = 250;

/** The most members one step of a snapshot's walk reads, an index range each, a quarter of the 4,096 one transaction may read. */
export const MOST_MEMBERS_A_WALK_STEP_READS = 1000;

export type SessionSyncOutboxEvent =
  | { readonly kind: "upsert"; readonly sessionId: Id<"sessions"> }
  | { readonly kind: "revoke"; readonly sessionId: Id<"sessions">; readonly revokedAt: number }
  | { readonly kind: "revokeAccount"; readonly accountId: Id<"accounts">; readonly revokedAt: number }
  | { readonly kind: "heartbeat" }
  | { readonly kind: "snapshot" }
  | { readonly kind: "syncPasskeys"; readonly accountId: Id<"accounts"> };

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
export const syncStateOf = async (db: DatabaseReader, organizationId: Id<"organizations">): Promise<Option.Option<SyncState>> =>
  Option.fromNullOr(
    await db
      .query("orgSessionSyncState")
      .withIndex("by_organization", (q) => q.eq("organizationId", organizationId))
      .unique(),
  );

/** The first message waiting in the organization's outbox; none when it is empty. */
const outboxHeadOf = async (db: DatabaseReader, organizationId: Id<"organizations">): Promise<Option.Option<Doc<"orgSessionSyncOutbox">>> =>
  Option.fromNullOr(
    await db
      .query("orgSessionSyncOutbox")
      .withIndex("by_organization_and_seq", (q) => q.eq("organizationId", organizationId))
      .first(),
  );

/** Whether a message is due to be pushed: one never tried is, and one whose push failed once its backoff ends. */
export const isDue = (message: Pick<Doc<"orgSessionSyncOutbox">, "attempts" | "nextAttemptAt">, now: number): boolean =>
  message.attempts === 0 || message.nextAttemptAt <= now;

/** What a transaction does about an organization's delivery: start one now, or record this one. */
type DeliveryStep = { readonly kind: "start" } | { readonly kind: "record"; readonly delivery: SessionSyncDelivery };

const START: DeliveryStep = { kind: "start" };

/**
 * The step that follows from what waits at the head of the outbox: nothing to deliver when it is empty; a delivery when
 * its first message is due; when that message is backing off, the retry `sessionSync:markOutboxFailed` scheduled for it.
 */
const stepForHead = (maybeHead: Option.Option<Doc<"orgSessionSyncOutbox">>, now: number): DeliveryStep =>
  Option.match(maybeHead, {
    onNone: () => ({ kind: "record", delivery: { kind: "idle" } }),
    onSome: (head) => (isDue(head, now) ? START : { kind: "record", delivery: { kind: "due", at: head.nextAttemptAt } }),
  });

/** Starts the delivery the step asks for, and answers the delivery to record in the organization's state. */
async function deliveryAfter(ctx: SessionSyncMutationCtx, organizationId: Id<"organizations">, step: DeliveryStep, now: number): Promise<SessionSyncDelivery> {
  if (step.kind === "record") return step.delivery;
  if (Option.isSome(ctx.maybeScheduler)) await ctx.maybeScheduler.value.runAfter(0, internal.sessionSync.drainOrganization, { organizationId });
  return { kind: "due", at: now };
}

/**
 * Appends the events to the organization's outbox in their order, and starts a delivery when none is under way: a
 * delivery under way delivers them, or one it starts as it ends (`sessionSync:finishDelivery`). `state` must be the
 * organization's state as this transaction last wrote it.
 */
async function appendToOutbox(ctx: SessionSyncMutationCtx, state: SyncState, events: ReadonlyArray<SessionSyncOutboxEvent>): Promise<void> {
  const { organizationId, nextSeq } = state;
  const now = Date.now();
  for (const [offset, event] of events.entries()) {
    await ctx.db.insert("orgSessionSyncOutbox", { organizationId, seq: nextSeq + offset, event, attempts: 0, nextAttemptAt: now, createdAt: now });
  }
  const step = await stepForAppended(ctx.db, state, now);
  await ctx.db.patch(state._id, { nextSeq: nextSeq + events.length, delivery: await deliveryAfter(ctx, organizationId, step, now) });
}

/** The step once messages are appended to the outbox: a delivery starts unless one is under way. */
async function stepForAppended(db: DatabaseReader, state: SyncState, now: number): Promise<DeliveryStep> {
  const maybeDelivery = Option.fromUndefinedOr(state.delivery);
  // A state from before 0.81.0 records no delivery: the head of its outbox, which the new messages are when it was empty, tells.
  if (Option.isNone(maybeDelivery)) return stepForHead(await outboxHeadOf(db, state.organizationId), now);
  return maybeDelivery.value.kind === "idle" ? START : { kind: "record", delivery: maybeDelivery.value };
}

/** `settleDelivery` once the head of the outbox is read. */
async function settleDeliveryFor(
  ctx: SessionSyncMutationCtx,
  state: SyncState,
  maybeHead: Option.Option<Doc<"orgSessionSyncOutbox">>,
  now: number,
): Promise<void> {
  await ctx.db.patch(state._id, { delivery: await deliveryAfter(ctx, state.organizationId, stepForHead(maybeHead, now), now) });
}

/**
 * Records in the organization's state who delivers what waits in its outbox, as this transaction reads it, and starts a
 * delivery when its first message is due: `idle` when nothing waits, so the next message starts one; a delivery starting
 * now; or the retry already scheduled for a first message that is backing off. A delivery ends with it
 * (`sessionSync:finishDelivery`), so a message queued while it ran, which started nothing, is delivered next; a lost one
 * is restarted with it (`sessionSync:resumeStalledDeliveries`).
 */
export async function settleDelivery(ctx: SessionSyncMutationCtx, state: SyncState, now: number): Promise<void> {
  await settleDeliveryFor(ctx, state, await outboxHeadOf(ctx.db, state.organizationId), now);
}

/**
 * Queues a heartbeat for an organization whose state records that nothing waits in its outbox, which starts a delivery,
 * and answers true. When something waits there all the same, written without the state, it settles the delivery instead
 * and queues nothing.
 */
export async function enqueueHeartbeat(ctx: SessionSyncMutationCtx, state: SyncState, now: number): Promise<boolean> {
  const maybeHead = await outboxHeadOf(ctx.db, state.organizationId);
  if (Option.isSome(maybeHead)) {
    await settleDeliveryFor(ctx, state, maybeHead, now);
    return false;
  }
  await appendToOutbox(ctx, state, [{ kind: "heartbeat" }]);
  return true;
}

/** Enqueues one ordered event for `organizationId` when that organization has session sync configured, and starts a delivery when none is under way. */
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
 * Enqueues `syncPasskeys` for every organization the account belongs to via `organizationMemberships`. An account in
 * more than `MOST_ORGANIZATIONS_TOLD` tells the first of them only, and is never refused for it: this runs when a
 * passkey is added, and an organization that isn't told simply does not trust the new passkey until the next session sync.
 */
export async function enqueueAccountPasskeysSync(ctx: SessionSyncMutationCtx, input: { readonly accountId: Id<"accounts"> }): Promise<number> {
  const memberships = await membershipsToTell(ctx.db, input.accountId);
  const told = await configuredStatesOf(ctx.db, memberships.slice(0, MOST_ORGANIZATIONS_TOLD));
  for (const state of told) await appendToOutbox(ctx, state, [{ kind: "syncPasskeys", accountId: input.accountId }]);
  return told.length;
}

const revokeEventsFor = async (
  db: DatabaseReader,
  input: { readonly accountId: Id<"accounts">; readonly sessionIds: ReadonlyArray<Id<"sessions">>; readonly revokedAt: number },
): Promise<ReadonlyArray<SessionSyncOutboxEvent>> => {
  if (input.sessionIds.length === 0) return [];
  return (await hasLiveSession(db, input.accountId))
    ? input.sessionIds.map((sessionId): SessionSyncOutboxEvent => ({ kind: "revoke", sessionId, revokedAt: input.revokedAt }))
    : [{ kind: "revokeAccount", accountId: input.accountId, revokedAt: input.revokedAt }];
};

/**
 * Tells every organization the account is in that a passkey was removed, together with any sessions that ended with it,
 * in one pass per organization. Call it after revoking those sessions, in the same transaction. Refuses the call whole
 * when the account is in more than `MOST_ORGANIZATIONS_TOLD` organizations or the messages would exceed
 * `MOST_MESSAGES_WRITTEN`, so a removed passkey or ended session is never left behind on an untold organization.
 */
export async function enqueueAccountPasskeyRemoved(
  ctx: SessionSyncMutationCtx,
  input: {
    readonly accountId: Id<"accounts">;
    readonly sessionIds: ReadonlyArray<Id<"sessions">>;
    readonly revokedAt: number;
  },
): Promise<number> {
  const { accountId, sessionIds, revokedAt } = input;
  const memberships = await membershipsToTell(ctx.db, accountId);
  if (memberships.length > MOST_ORGANIZATIONS_TOLD) throw inTooManyOrganizations();
  const told = await configuredStatesOf(ctx.db, memberships);
  if (told.length === 0) return 0;
  const revokeEvents = await revokeEventsFor(ctx.db, { accountId, sessionIds, revokedAt });
  const events: ReadonlyArray<SessionSyncOutboxEvent> = [...revokeEvents, { kind: "syncPasskeys", accountId }];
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

/** Whether an organization can be sent the session: only one whose organization master is sealed. */
const isSendable = (session: Pick<Doc<"sessions">, "sealedOrgMaster" | "orgMasterKeyVersion">): boolean =>
  Option.isSome(Option.fromUndefinedOr(session.sealedOrgMaster)) && Option.isSome(Option.fromUndefinedOr(session.orgMasterKeyVersion));

interface WalkStep {
  /** The live sessions read, sendable or not, in the walk's order. */
  readonly sessions: ReadonlyArray<Doc<"sessions">>;
  /** Where the next step goes on from; none when this one read the last. */
  readonly maybeNext: Option.Option<SnapshotWalkPosition>;
}

const afterSessionOf = (session: Doc<"sessions">): SnapshotWalkPosition => ({
  kind: "afterSession",
  accountId: session.accountId,
  expiresAt: session.expiresAt,
  creationTime: session._creationTime,
});

/** Where in this member's live sessions a step goes on from: after a session of it, or none for its first. */
const resumesWithin = (maybeFrom: Option.Option<SnapshotWalkPosition>, accountId: Id<"accounts">): Option.Option<LiveSessionPosition> =>
  Option.flatMap(maybeFrom, (from) =>
    from.kind === "afterSession" && from.accountId === accountId ? Option.some({ expiresAt: from.expiresAt, creationTime: from.creationTime }) : Option.none(),
  );

/**
 * One step of a walk over the live sessions of an organization's members, by member and then by
 * `liveSessionsOfAccountAfter`'s order, from the first or from `maybeFrom`: at most `MOST_SESSIONS_A_SNAPSHOT_CARRIES`
 * sessions of at most `MOST_MEMBERS_A_WALK_STEP_READS` members, so it fits one transaction. Steps that go on from each
 * other read every session live throughout and every member throughout. A member who joins meanwhile is sent their live
 * sessions by `enqueueMemberAdded`, and a session that opens meanwhile by `enqueueAccountSessionUpsert`.
 */
async function walkLiveSessions(db: DatabaseReader, organizationId: Id<"organizations">, maybeFrom: Option.Option<SnapshotWalkPosition>): Promise<WalkStep> {
  const members = await db
    .query("organizationMemberships")
    .withIndex("by_organization_and_account", (q) => {
      const ofOrganization = q.eq("organizationId", organizationId);
      return Option.match(maybeFrom, {
        onNone: () => ofOrganization,
        onSome: (from) => (from.kind === "afterAccount" ? ofOrganization.gt("accountId", from.accountId) : ofOrganization.gte("accountId", from.accountId)),
      });
    })
    .take(MOST_MEMBERS_A_WALK_STEP_READS + 1);
  const visited = members.slice(0, MOST_MEMBERS_A_WALK_STEP_READS);
  const sessions: Array<Doc<"sessions">> = [];
  for (const { accountId } of visited) {
    const room = MOST_SESSIONS_A_SNAPSHOT_CARRIES - sessions.length;
    const read = await liveSessionsOfAccountAfter(db, { accountId, maybeAfter: resumesWithin(maybeFrom, accountId), limit: room + 1 });
    const fitting = read.slice(0, room);
    sessions.push(...fitting);
    if (read.length > room && Arr.isReadonlyArrayNonEmpty(fitting)) return { sessions, maybeNext: Option.some(afterSessionOf(Arr.lastNonEmpty(fitting))) };
    if (sessions.length === MOST_SESSIONS_A_SNAPSHOT_CARRIES) return { sessions, maybeNext: Option.some({ kind: "afterAccount", accountId }) };
  }
  const maybeLastVisited = Arr.last(visited);
  return {
    sessions,
    maybeNext:
      members.length > visited.length
        ? Option.map(maybeLastVisited, ({ accountId }): SnapshotWalkPosition => ({ kind: "afterAccount", accountId }))
        : Option.none(),
  };
}

/** How far preparing a snapshot has got: more to queue, all queued, or the snapshot is no longer waiting to be sent. */
export type SnapshotQueuing = "more" | "queued" | "gone";

/**
 * One step, one transaction, of preparing the snapshot at `outboxId` to be sent. The first fixes the sessions it carries:
 * the first `MOST_SESSIONS_A_SNAPSHOT_CARRIES` live sessions of the organization's members. Each later step queues the next
 * as many as `upsert`s behind everything already in the outbox, so the organization, which drops every session a snapshot
 * leaves out, has them again once they are delivered right after it. A message about a session that changes meanwhile is
 * queued after the snapshot too, and an `upsert` reads its session again when it is sent, so one that ended goes as a
 * `revoke`. Once every session is queued the step answers `queued` and queues nothing more, so a snapshot retried after a
 * failure sends the same sessions and its rest is in the outbox once. `gone` when the snapshot was sent meanwhile, or the
 * organization's session sync was removed.
 */
export async function queueSnapshotStep(
  ctx: SessionSyncMutationCtx,
  input: { readonly organizationId: Id<"organizations">; readonly outboxId: Id<"orgSessionSyncOutbox"> },
): Promise<SnapshotQueuing> {
  const maybeRow = Option.filter(Option.fromNullOr(await ctx.db.get(input.outboxId)), ({ organizationId }) => organizationId === input.organizationId);
  const maybeState = await syncStateOf(ctx.db, input.organizationId);
  if (Option.isNone(maybeRow) || Option.isNone(maybeState)) return "gone";
  const { event } = maybeRow.value;
  if (event.kind !== "snapshot") return "gone";
  const maybeContents = Option.fromUndefinedOr(event.contents);
  const maybeFrom = Option.flatMap(maybeContents, ({ rest }) => (rest.kind === "queued" ? Option.none() : Option.some(rest)));
  if (Option.isSome(maybeContents) && Option.isNone(maybeFrom)) return "queued";
  const step = await walkLiveSessions(ctx.db, input.organizationId, maybeFrom);
  const sendable = step.sessions.filter(isSendable);
  const rest = Option.getOrElse(step.maybeNext, () => ({ kind: "queued" as const }));
  const sessionIds = Option.match(maybeContents, {
    onNone: () => sendable.map(({ _id }) => _id),
    onSome: (contents) => contents.sessionIds,
  });
  if (Option.isSome(maybeContents) && sendable.length > 0) {
    await appendToOutbox(
      ctx,
      maybeState.value,
      sendable.map(({ _id }): SessionSyncOutboxEvent => ({ kind: "upsert", sessionId: _id })),
    );
  }
  await ctx.db.patch(maybeRow.value._id, { event: { kind: "snapshot", contents: { sessionIds, rest } } });
  return Option.isSome(step.maybeNext) ? "more" : "queued";
}
