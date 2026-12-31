import { v, type Infer } from "convex/values";

/** The next live session a snapshot's walk reads: the first of the members after this account. */
const afterAccount = v.object({ kind: v.literal("afterAccount"), accountId: v.id("accounts") });

/** The next live session a snapshot's walk reads: the one after this session of its account, then the members after it. */
const afterSession = v.object({ kind: v.literal("afterSession"), accountId: v.id("accounts"), expiresAt: v.number(), creationTime: v.number() });

/** Where a walk over an organization's live sessions goes on from (`walkLiveSessions` in `sessionSync.ts`). */
export const snapshotWalkPosition = v.union(afterAccount, afterSession);
export type SnapshotWalkPosition = Infer<typeof snapshotWalkPosition>;

/**
 * What a snapshot carries, fixed when its delivery first reaches it, so a retry sends the same sessions: those it carries,
 * and where the rest are queued from as `upsert`s behind it, `queued` once all of them are.
 */
const snapshotContents = v.object({
  sessionIds: v.array(v.id("sessions")),
  rest: v.union(afterAccount, afterSession, v.object({ kind: v.literal("queued") })),
});

/**
 * Whether a delivery of an organization's outbox is under way (`orgSessionSyncState.delivery`): `idle` when nothing waits in
 * it, so the next message starts one; `due` when something waits, `at` the time a delivery last started or delivered a
 * message, or the time its retry is scheduled for after a push failed. A delivery whose `at` is a minute past is taken as
 * lost, and `sessionSync:resumeStalledDeliveries` starts another.
 */
export const sessionSyncDelivery = v.union(v.object({ kind: v.literal("idle") }), v.object({ kind: v.literal("due"), at: v.number() }));
export type SessionSyncDelivery = Infer<typeof sessionSyncDelivery>;

/** Public passkey credential pushed to organizations for local WebAuthn `twoFactor:approve` verification. */
export const syncedPasskey = v.object({ credentialId: v.string(), publicKey: v.string() });

/** A message in an organization's session sync outbox (`orgSessionSyncOutbox`). A snapshot has no `contents` until its delivery reaches it. */
export const sessionSyncOutboxEvent = v.union(
  v.object({ kind: v.literal("upsert"), sessionId: v.id("sessions") }),
  v.object({ kind: v.literal("revoke"), sessionId: v.id("sessions"), revokedAt: v.number() }),
  v.object({ kind: v.literal("revokeAccount"), accountId: v.id("accounts"), revokedAt: v.number() }),
  v.object({ kind: v.literal("heartbeat") }),
  v.object({ kind: v.literal("snapshot"), contents: v.optional(snapshotContents) }),
  v.object({ kind: v.literal("syncPasskeys"), accountId: v.id("accounts") }),
);
