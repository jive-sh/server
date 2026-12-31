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

/** A message in an organization's session sync outbox (`orgSessionSyncOutbox`). A snapshot has no `contents` until its delivery reaches it. */
export const sessionSyncOutboxEvent = v.union(
  v.object({ kind: v.literal("upsert"), sessionId: v.id("sessions") }),
  v.object({ kind: v.literal("revoke"), sessionId: v.id("sessions"), revokedAt: v.number() }),
  v.object({ kind: v.literal("revokeAccount"), accountId: v.id("accounts"), revokedAt: v.number() }),
  v.object({ kind: v.literal("heartbeat") }),
  v.object({ kind: v.literal("snapshot"), contents: v.optional(snapshotContents) }),
);
