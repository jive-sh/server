import { ConvexError } from "convex/values";
import validatePackageName from "validate-npm-package-name";
import type { PaginationOptions } from "convex/server";
import type { Doc, Id } from "../_generated/dataModel";
import type { DatabaseReader, DatabaseWriter } from "../_generated/server";
import { membershipOf } from "./organizationMembership";
import { extendLiveSession, NOT_SIGNED_IN, resolveSession } from "./sessions";
import { usernameOf } from "./usernames";
import type { FeedbackSection } from "./feedbackValues";

export const MISSING_FEEDBACK = "That discussion is unavailable.";
export const ONLY_AUTHOR = "Only the author can edit this.";
export const ONLY_AUTHOR_OR_MODERATOR = "Only the author or a jive-sh owner can remove this.";

type Item = Doc<"feedbackPosts"> | Doc<"feedbackComments">;

export async function feedbackSession(db: DatabaseReader, sessionToken: string): Promise<Doc<"sessions">> {
  const session = await resolveSession(db, sessionToken);
  if (session === null || await db.get(session.accountId) === null) throw new ConvexError(NOT_SIGNED_IN);
  return session;
}

export async function feedbackWrite(db: DatabaseWriter, sessionToken: string): Promise<Id<"accounts">> {
  const session = await feedbackSession(db, sessionToken);
  await extendLiveSession(db, session);
  return session.accountId;
}

export async function moderatesFeedback(db: DatabaseReader, accountId: Id<"accounts">): Promise<boolean> {
  const organization = await db.query("organizations").withIndex("by_name", (q) => q.eq("name", "jive-sh")).unique();
  return organization !== null && (await membershipOf(db, organization._id, accountId))?.role === "owner";
}

export function requireAuthor(item: Item, accountId: Id<"accounts">): void {
  if (item.authorId !== accountId) throw new ConvexError(ONLY_AUTHOR);
}

export async function requireRemover(db: DatabaseReader, item: Item, accountId: Id<"accounts">): Promise<void> {
  if (item.authorId !== accountId && !await moderatesFeedback(db, accountId)) throw new ConvexError(ONLY_AUTHOR_OR_MODERATOR);
}

export async function visiblePost(db: DatabaseReader, postId: Id<"feedbackPosts">): Promise<Doc<"feedbackPosts">> {
  const post = await db.get(postId);
  if (post?.visible !== true) throw new ConvexError(MISSING_FEEDBACK);
  return post;
}

export async function visibleComment(db: DatabaseReader, commentId: Id<"feedbackComments">): Promise<Doc<"feedbackComments">> {
  const comment = await db.get(commentId);
  if (comment?.visible !== true) throw new ConvexError(MISSING_FEEDBACK);
  await visiblePost(db, comment.postId);
  return comment;
}

export function feedbackText(value: string, field: string, limit: number): void {
  if (value.length > limit || value.trim().length === 0) {
    throw new ConvexError(field + " must contain text and be at most " + limit + " characters.");
  }
}

export const FEEDBACK_WINDOW_MS = 60 * 60 * 1000;
export const FEEDBACK_LIMITS = { post: 5, comment: 30 } as const;

export async function addActivity(db: DatabaseWriter, accountId: Id<"accounts">, kind: "post" | "comment"): Promise<void> {
  const now = Date.now();
  const limit = FEEDBACK_LIMITS[kind];
  const recent = await db.query("feedbackActivity").withIndex("by_account_and_kind", (q) =>
    q.eq("accountId", accountId).eq("kind", kind).gt("at", now - FEEDBACK_WINDOW_MS)).take(limit);
  if (recent.length >= limit) throw new ConvexError("You have reached the hourly limit for new " + kind + "s.");
  await db.insert("feedbackActivity", { accountId, kind, at: now });
}

export function pageOptions(paginationOpts: PaginationOptions): PaginationOptions {
  return {
    ...paginationOpts,
    numItems: Math.max(1, Math.min(50, paginationOpts.numItems)),
    maximumRowsRead: 100,
  };
}

function voteOf(db: DatabaseReader, target: Item["_id"], accountId: Id<"accounts">) {
  return db.query("feedbackVotes").withIndex("by_target_and_account", (q) =>
    q.eq("target", target).eq("accountId", accountId)).unique();
}

export async function feedbackPresentation(db: DatabaseReader, item: Item, accountId: Id<"accounts">, moderator: boolean) {
  const [author, vote] = await Promise.all([
    item.authorId === undefined ? null : db.get(item.authorId),
    voteOf(db, item._id, accountId),
  ]);
  const canEdit = item.authorId === accountId;
  const myVote: -1 | 0 | 1 = vote?.vote ?? 0;
  return {
    body: item.body,
    createdAt: item.createdAt,
    editedAt: item.editedAt ?? null,
    author: author === null ? null : { username: usernameOf(author) },
    score: item.score,
    myVote,
    canEdit,
    canRemove: canEdit || moderator,
  };
}

/** The vote and its score change share a transaction. Concurrent votes retry against the latest score and vote. */
export async function saveVote(db: DatabaseWriter, item: Item, accountId: Id<"accounts">, vote: -1 | 0 | 1) {
  const previous = await voteOf(db, item._id, accountId);
  const before = previous?.vote ?? 0;
  if (before === vote) return { score: item.score, myVote: vote };
  if (previous === null && vote !== 0) await db.insert("feedbackVotes", { accountId, target: item._id, vote });
  else if (previous !== null && vote === 0) await db.delete(previous._id);
  else if (previous !== null && vote !== 0) await db.patch(previous._id, { vote });
  const score = item.score + vote - before;
  await db.patch(item._id, { score });
  return { score, myVote: vote };
}

export function allowsPackage(section: FeedbackSection, packageName: string | null | undefined): void {
  if (typeof packageName !== "string") return;
  if (section === "platform") throw new ConvexError("Platform posts cannot name a package.");
  if (packageName.length > 214 || !validatePackageName(packageName).validForOldPackages) {
    throw new ConvexError("Enter the name of a public npm package.");
  }
}

/** Check the latest manifest through an anonymous registry request. */
export async function requirePublicPackage(packageName: string, registry = "https://registry.npmjs.org/"): Promise<void> {
  const unavailable = "npm could not verify that package. Try again.";
  let response: Response;
  try {
    response = await fetch(new URL(encodeURIComponent(packageName) + "/latest", registry), {
      headers: { accept: "application/json" }, signal: AbortSignal.timeout(8_000), redirect: "error",
    });
  } catch {
    throw new ConvexError(unavailable);
  }
  const missing = "That public npm package was not found.";
  if ([401, 403, 404, 410].includes(response.status)) throw new ConvexError(missing);
  if (!response.ok) throw new ConvexError(unavailable);
  const manifest = await response.json().catch(() => null);
  if (manifest?.name !== packageName || typeof manifest.version !== "string" || manifest.private === true) {
    throw new ConvexError(missing);
  }
}
