import { ConvexError } from "convex/values";
import { Option, Result, Schema, pipe } from "effect";
import validatePackageName from "validate-npm-package-name";
import type { PaginationOptions } from "convex/server";
import type { Doc, Id } from "../_generated/dataModel";
import type { DatabaseReader, DatabaseWriter } from "../_generated/server";
import { documentOf } from "./documents";
import { isOwnerOf, organizationNamed } from "./organizationMembership";
import { accountOf, extendLiveSession, liveSession, notSignedIn } from "./sessions";
import { usernameOf } from "./usernames";
import { attemptIdLimit, type FeedbackSection } from "./feedbackValues";

export const MISSING_FEEDBACK = "That discussion is unavailable.";
export const ONLY_AUTHOR = "Only the author can edit this.";
export const ONLY_AUTHOR_OR_MODERATOR = "Only the author or a jive-sh owner can remove this.";

type Item = Doc<"feedbackPosts"> | Doc<"feedbackComments">;

export async function feedbackSession(db: DatabaseReader, sessionToken: string): Promise<Doc<"sessions">> {
  const maybeSession = await liveSession(db, sessionToken);
  if (Option.isNone(await accountOf(db, maybeSession))) throw notSignedIn();
  return Option.getOrThrowWith(maybeSession, notSignedIn);
}

export async function feedbackWrite(db: DatabaseWriter, sessionToken: string): Promise<Id<"accounts">> {
  const session = await feedbackSession(db, sessionToken);
  await extendLiveSession(db, session);
  return session.accountId;
}

export async function moderatesFeedback(db: DatabaseReader, accountId: Id<"accounts">): Promise<boolean> {
  const maybeOrganization = await organizationNamed(db, "jive-sh");
  return Option.isSome(maybeOrganization) && (await isOwnerOf(db, maybeOrganization.value._id, accountId));
}

/** Whether the account wrote it. A removed item, and one whose author's account was deleted, is nobody's. */
const isAuthor = (item: Item, accountId: Id<"accounts">): boolean => Option.contains(Option.fromUndefinedOr(item.authorId), accountId);

export function requireAuthor(item: Item, accountId: Id<"accounts">): void {
  if (!isAuthor(item, accountId)) throw new ConvexError(ONLY_AUTHOR);
}

export async function requireRemover(db: DatabaseReader, item: Item, accountId: Id<"accounts">): Promise<void> {
  if (!isAuthor(item, accountId) && !(await moderatesFeedback(db, accountId))) throw new ConvexError(ONLY_AUTHOR_OR_MODERATOR);
}

const visibleItem = <Shown extends Item>(maybeItem: Option.Option<Shown>): Shown =>
  pipe(
    maybeItem,
    Option.filter(({ visible }) => visible),
    Option.getOrThrowWith(() => new ConvexError(MISSING_FEEDBACK)),
  );

export const visiblePost = async (db: DatabaseReader, postId: Id<"feedbackPosts">): Promise<Doc<"feedbackPosts">> =>
  visibleItem(Option.fromNullOr(await db.get(postId)));

export async function visibleComment(db: DatabaseReader, commentId: Id<"feedbackComments">): Promise<Doc<"feedbackComments">> {
  const comment = visibleItem(Option.fromNullOr(await db.get(commentId)));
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

async function addActivity(db: DatabaseWriter, accountId: Id<"accounts">, kind: "post" | "comment"): Promise<Id<"feedbackActivity">> {
  const now = Date.now();
  const limit = FEEDBACK_LIMITS[kind];
  const recent = await db
    .query("feedbackActivity")
    .withIndex("by_account_and_kind", (q) =>
      q
        .eq("accountId", accountId)
        .eq("kind", kind)
        .gt("at", now - FEEDBACK_WINDOW_MS),
    )
    .take(limit);
  if (recent.length >= limit) throw new ConvexError("You have reached the hourly limit for new " + kind + "s.");
  return await db.insert("feedbackActivity", { accountId, kind, at: now });
}

const FEEDBACK_KINDS = { feedbackPosts: "post", feedbackComments: "comment" } as const;

/**
 * Inserts a post or a comment within its author's hourly limit, and once for an `attemptId`: a repeat gets the id of the one
 * the first call made, and counts toward no limit. An attempt is looked up only among the author's own, and is forgotten with
 * its activity (`feedback:pruneActivity`). A call that names none always inserts.
 */
export async function insertOnce<Table extends keyof typeof FEEDBACK_KINDS>(
  db: DatabaseWriter,
  input: {
    readonly accountId: Id<"accounts">;
    readonly table: Table;
    readonly maybeAttemptId: Option.Option<string>;
    readonly insert: () => Promise<Id<Table>>;
  },
): Promise<Id<Table>> {
  const { accountId, table, maybeAttemptId, insert } = input;
  const kind = FEEDBACK_KINDS[table];
  if (Option.isNone(maybeAttemptId)) {
    await addActivity(db, accountId, kind);
    return await insert();
  }
  const id = maybeAttemptId.value;
  feedbackText(id, "Attempt ID", attemptIdLimit);
  const maybeFirst = Option.fromNullOr(
    await db
      .query("feedbackActivity")
      .withIndex("by_account_kind_and_attempt", (q) => q.eq("accountId", accountId).eq("kind", kind).eq("attempt.id", id))
      .unique(),
  );
  const maybeMade = pipe(
    maybeFirst,
    Option.flatMap((activity) => Option.fromUndefinedOr(activity.attempt)),
    Option.flatMapNullishOr(({ made }) => db.normalizeId(table, made)),
  );
  if (Option.isSome(maybeMade)) return maybeMade.value;
  const activityId = await addActivity(db, accountId, kind);
  const made = await insert();
  await db.patch(activityId, { attempt: { id, made } });
  return made;
}

export function pageOptions(paginationOpts: PaginationOptions): PaginationOptions {
  return {
    ...paginationOpts,
    numItems: Math.max(1, Math.min(50, paginationOpts.numItems)),
    maximumRowsRead: 100,
  };
}

const voteOf = async (db: DatabaseReader, target: Item["_id"], accountId: Id<"accounts">): Promise<Option.Option<Doc<"feedbackVotes">>> =>
  Option.fromNullOr(
    await db
      .query("feedbackVotes")
      .withIndex("by_target_and_account", (q) => q.eq("target", target).eq("accountId", accountId))
      .unique(),
  );

type Vote = -1 | 0 | 1;
const votedOf = (maybeVote: Option.Option<Doc<"feedbackVotes">>): Vote => Option.match(maybeVote, { onNone: () => 0, onSome: ({ vote }) => vote });

/** The fields clients read as null for none. */
const encodePresentation = Schema.encodeSync(
  Schema.Struct({
    editedAt: Schema.OptionFromNullOr(Schema.Number),
    author: Schema.OptionFromNullOr(Schema.Struct({ username: Schema.String })),
  }),
);

export async function feedbackPresentation(db: DatabaseReader, item: Item, accountId: Id<"accounts">, moderator: boolean) {
  const [maybeAuthor, maybeVote] = await Promise.all([documentOf(db, Option.fromUndefinedOr(item.authorId)), voteOf(db, item._id, accountId)]);
  const canEdit = isAuthor(item, accountId);
  return {
    ...encodePresentation({
      editedAt: Option.fromUndefinedOr(item.editedAt),
      author: Option.map(maybeAuthor, (author) => ({ username: usernameOf(author) })),
    }),
    body: item.body,
    createdAt: item.createdAt,
    score: item.score,
    myVote: votedOf(maybeVote),
    canEdit,
    canRemove: canEdit || moderator,
  };
}

/** The vote and its score change share a transaction. Concurrent votes retry against the latest score and vote. */
export async function saveVote(db: DatabaseWriter, item: Item, accountId: Id<"accounts">, vote: Vote) {
  const maybePrevious = await voteOf(db, item._id, accountId);
  const before = votedOf(maybePrevious);
  if (before === vote) return { score: item.score, myVote: vote };
  if (Option.isNone(maybePrevious)) {
    if (vote !== 0) await db.insert("feedbackVotes", { accountId, target: item._id, vote });
  } else if (vote === 0) await db.delete(maybePrevious.value._id);
  else await db.patch(maybePrevious.value._id, { vote });
  const score = item.score + vote - before;
  await db.patch(item._id, { score });
  return { score, myVote: vote };
}

/** Refuses a package a post of this section may not name. */
export function allowsPackage(section: FeedbackSection, maybePackageName: Option.Option<string>): void {
  if (Option.isNone(maybePackageName)) return;
  if (section === "platform") throw new ConvexError("Platform posts cannot name a package.");
  if (maybePackageName.value.length > 214 || !validatePackageName(maybePackageName.value).validForOldPackages) {
    throw new ConvexError("Enter the name of a public npm package.");
  }
}

const Manifest = Schema.fromJsonString(Schema.Struct({ name: Schema.String, version: Schema.String, private: Schema.OptionFromOptionalKey(Schema.Unknown) }));

/** Check the latest manifest through an anonymous registry request: npm's own, or the one tests serve. */
export async function requirePublicPackage(packageName: string, maybeRegistry: Option.Option<string>): Promise<void> {
  const unavailable = "npm could not verify that package. Try again.";
  const registry = Option.getOrElse(maybeRegistry, () => "https://registry.npmjs.org/");
  let response: Response;
  try {
    response = await fetch(new URL(encodeURIComponent(packageName) + "/latest", registry), {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(8_000),
      redirect: "error",
    });
  } catch {
    throw new ConvexError(unavailable);
  }
  const missing = "That public npm package was not found.";
  if ([401, 403, 404, 410].includes(response.status)) throw new ConvexError(missing);
  if (!response.ok) throw new ConvexError(unavailable);
  // An answer that can't be read names no package, so it is refused as a missing one is.
  const manifest = await response.text().then(Schema.decodeUnknownResult(Manifest), Result.fail);
  if (Result.isFailure(manifest) || manifest.success.name !== packageName || Option.contains(manifest.success.private, true)) {
    throw new ConvexError(missing);
  }
}
