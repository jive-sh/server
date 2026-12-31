import { paginationOptsValidator, paginationResultValidator } from "convex/server";
import { v, type ObjectType } from "convex/values";
import { Option, Schema, Struct } from "effect";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { action, internalMutation, internalQuery, mutation, query } from "./_generated/server";
import {
  allowsPackage,
  feedbackPresentation,
  feedbackSession,
  feedbackText,
  feedbackWrite,
  FEEDBACK_WINDOW_MS,
  insertOnce,
  moderatesFeedback,
  pageOptions,
  requireAuthor,
  requirePublicPackage,
  requireRemover,
  saveVote,
  visibleComment,
  visiblePost,
} from "./model/feedback";
import { commentLimit, feedbackComment, feedbackPost, feedbackSection, feedbackVote, postLimit, titleLimit } from "./model/feedbackValues";
import { optionalField } from "./model/optionalField";

const session = { sessionToken: v.string() };
const post = { ...session, postId: v.id("feedbackPosts") };
const comment = { ...session, commentId: v.id("feedbackComments") };
const postText = { title: v.string(), body: v.string() };
/** An id the client makes up for one post or comment and sends again with every repeat of it, whose answer is then the first one's. */
const attempt = { attemptId: v.optional(v.string()) };
const newPost = { ...session, ...postText, ...attempt, section: feedbackSection, packageName: v.optional(v.string()) };
const postChange = { ...post, ...postText, packageName: v.optional(v.union(v.string(), v.null())) };

const decodePackageField = Schema.decodeUnknownSync(Schema.Struct({ packageName: Schema.OptionFromOptionalKey(Schema.OptionFromNullOr(Schema.String)) }));
/** What an edit does with the package a post names: none keeps it (the client left the field out), and some replaces it, with none when the client sent null to clear it. */
const packageChangeOf = (args: Pick<ObjectType<typeof postChange>, "packageName">): Option.Option<Option.Option<string>> =>
  decodePackageField(args).packageName;

/** Tests serve a registry of their own; production asks npm's. */
const packageRegistry = () => Option.fromUndefinedOr(process.env["FEEDBACK_NPM_REGISTRY_URL"]);

function checkPostText(title: string, body: string): void {
  feedbackText(title, "Title", titleLimit);
  feedbackText(body, "Post", postLimit);
}

/** Clients read a post that names no package as null. */
const encodePackageName = Schema.encodeSync(Schema.Struct({ packageName: Schema.OptionFromNullOr(Schema.String) }));

export const listPosts = query({
  args: { ...session, section: feedbackSection, paginationOpts: paginationOptsValidator },
  returns: paginationResultValidator(feedbackPost),
  handler: async (ctx, { sessionToken, section, paginationOpts }) => {
    const { accountId } = await feedbackSession(ctx.db, sessionToken);
    const moderator = await moderatesFeedback(ctx.db, accountId);
    const result = await ctx.db
      .query("feedbackPosts")
      .withIndex("by_section_and_score", (q) => q.eq("section", section).eq("visible", true))
      .order("desc")
      .paginate(pageOptions(paginationOpts));
    return {
      ...result,
      page: await Promise.all(
        result.page.map(async (entry) => ({
          ...(await feedbackPresentation(ctx.db, entry, accountId, moderator)),
          postId: entry._id,
          section: entry.section,
          title: entry.title,
          ...encodePackageName({ packageName: Option.fromUndefinedOr(entry.packageName) }),
        })),
      ),
    };
  },
});

export const listComments = query({
  args: { ...post, paginationOpts: paginationOptsValidator },
  returns: paginationResultValidator(feedbackComment),
  handler: async (ctx, { sessionToken, postId, paginationOpts }) => {
    const { accountId } = await feedbackSession(ctx.db, sessionToken);
    await visiblePost(ctx.db, postId);
    const moderator = await moderatesFeedback(ctx.db, accountId);
    const result = await ctx.db
      .query("feedbackComments")
      .withIndex("by_post_and_time", (q) => q.eq("postId", postId).eq("visible", true))
      .order("asc")
      .paginate(pageOptions(paginationOpts));
    return {
      ...result,
      page: await Promise.all(
        result.page.map(async (entry) => ({
          ...(await feedbackPresentation(ctx.db, entry, accountId, moderator)),
          commentId: entry._id,
          postId,
        })),
      ),
    };
  },
});

/**
 * Check authority before an action asks npm. Its final mutation checks the current authority again. Answers the section
 * of the post an edit names, or null for a new post.
 */
export const postWriteSubject = internalQuery({
  args: { ...session, postId: v.optional(v.id("feedbackPosts")) },
  returns: v.union(feedbackSection, v.null()),
  handler: async (ctx, { sessionToken, ...edited }) => {
    const { accountId } = await feedbackSession(ctx.db, sessionToken);
    const maybePostId = Option.fromUndefinedOr(edited.postId);
    if (Option.isNone(maybePostId)) return;
    const item = await visiblePost(ctx.db, maybePostId.value);
    requireAuthor(item, accountId);
    return item.section;
  },
});

export const createPost = action({
  args: newPost,
  returns: v.id("feedbackPosts"),
  handler: async (ctx, args): Promise<Id<"feedbackPosts">> => {
    await ctx.runQuery(internal.feedback.postWriteSubject, { sessionToken: args.sessionToken });
    checkPostText(args.title, args.body);
    const maybePackageName = Option.fromUndefinedOr(args.packageName);
    allowsPackage(args.section, maybePackageName);
    if (Option.isSome(maybePackageName)) await requirePublicPackage(maybePackageName.value, packageRegistry());
    return await ctx.runMutation(internal.feedback.insertPost, args);
  },
});

export const insertPost = internalMutation({
  args: newPost,
  returns: v.id("feedbackPosts"),
  handler: async (ctx, { sessionToken, ...sent }) => {
    const accountId = await feedbackWrite(ctx.db, sessionToken);
    const fields = Struct.omit(sent, ["attemptId"]);
    checkPostText(fields.title, fields.body);
    allowsPackage(fields.section, Option.fromUndefinedOr(fields.packageName));
    return await insertOnce(ctx.db, {
      accountId,
      table: "feedbackPosts",
      maybeAttemptId: Option.fromUndefinedOr(sent.attemptId),
      insert: () => ctx.db.insert("feedbackPosts", { ...fields, authorId: accountId, createdAt: Date.now(), score: 0, visible: true }),
    });
  },
});

export const editPost = action({
  args: postChange,
  returns: v.null(),
  handler: async (ctx, args) => {
    const maybeSection = Option.fromNullOr(await ctx.runQuery(internal.feedback.postWriteSubject, { sessionToken: args.sessionToken, postId: args.postId }));
    checkPostText(args.title, args.body);
    const maybePackageName = Option.flatten(packageChangeOf(args));
    if (Option.isSome(maybeSection)) allowsPackage(maybeSection.value, maybePackageName);
    if (Option.isSome(maybePackageName)) await requirePublicPackage(maybePackageName.value, packageRegistry());
    await ctx.runMutation(internal.feedback.updatePost, args);
  },
});

export const updatePost = internalMutation({
  args: postChange,
  returns: v.null(),
  handler: async (ctx, { sessionToken, postId, title, body, ...named }) => {
    const accountId = await feedbackWrite(ctx.db, sessionToken);
    const item = await visiblePost(ctx.db, postId);
    requireAuthor(item, accountId);
    checkPostText(title, body);
    const maybeChange = packageChangeOf(named);
    allowsPackage(item.section, Option.flatten(maybeChange));
    const maybePackageName = Option.getOrElse(maybeChange, () => Option.fromUndefinedOr(item.packageName));
    await ctx.db.replace(postId, {
      ...Struct.omit(item, ["packageName"]),
      title,
      body,
      editedAt: Date.now(),
      ...optionalField("packageName", maybePackageName),
    });
  },
});

export const deletePost = mutation({
  args: post,
  returns: v.null(),
  handler: async (ctx, { sessionToken, postId }) => {
    const accountId = await feedbackWrite(ctx.db, sessionToken);
    const item = await visiblePost(ctx.db, postId);
    await requireRemover(ctx.db, item, accountId);
    await ctx.db.replace(postId, { ...Struct.omit(item, ["packageName", "authorId"]), visible: false, title: "", body: "" });
  },
});

export const createComment = mutation({
  args: { ...post, ...attempt, body: v.string() },
  returns: v.id("feedbackComments"),
  handler: async (ctx, { sessionToken, postId, body, ...sent }) => {
    const accountId = await feedbackWrite(ctx.db, sessionToken);
    await visiblePost(ctx.db, postId);
    feedbackText(body, "Comment", commentLimit);
    return await insertOnce(ctx.db, {
      accountId,
      table: "feedbackComments",
      maybeAttemptId: Option.fromUndefinedOr(sent.attemptId),
      insert: () => ctx.db.insert("feedbackComments", { postId, body, authorId: accountId, createdAt: Date.now(), score: 0, visible: true }),
    });
  },
});

export const editComment = mutation({
  args: { ...comment, body: v.string() },
  returns: v.null(),
  handler: async (ctx, { sessionToken, commentId, body }) => {
    const accountId = await feedbackWrite(ctx.db, sessionToken);
    const item = await visibleComment(ctx.db, commentId);
    requireAuthor(item, accountId);
    feedbackText(body, "Comment", commentLimit);
    await ctx.db.patch(commentId, { body, editedAt: Date.now() });
  },
});

export const deleteComment = mutation({
  args: comment,
  returns: v.null(),
  handler: async (ctx, { sessionToken, commentId }) => {
    const accountId = await feedbackWrite(ctx.db, sessionToken);
    const item = await visibleComment(ctx.db, commentId);
    await requireRemover(ctx.db, item, accountId);
    await ctx.db.replace(commentId, { ...Struct.omit(item, ["authorId"]), visible: false, body: "" });
  },
});

const score = v.object({ score: v.number(), myVote: feedbackVote });

export const votePost = mutation({
  args: { ...post, vote: feedbackVote },
  returns: score,
  handler: async (ctx, { sessionToken, postId, vote }) => {
    const accountId = await feedbackWrite(ctx.db, sessionToken);
    return await saveVote(ctx.db, await visiblePost(ctx.db, postId), accountId, vote);
  },
});

export const voteComment = mutation({
  args: { ...comment, vote: feedbackVote },
  returns: score,
  handler: async (ctx, { sessionToken, commentId, vote }) => {
    const accountId = await feedbackWrite(ctx.db, sessionToken);
    return await saveVote(ctx.db, await visibleComment(ctx.db, commentId), accountId, vote);
  },
});

/** Deletes activity older than the hourly limits count, and the attempt ids kept on it. */
export const pruneActivity = internalMutation({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    const expired = await ctx.db
      .query("feedbackActivity")
      .withIndex("by_time", (q) => q.lte("at", Date.now() - FEEDBACK_WINDOW_MS))
      .take(512);
    for (const entry of expired) await ctx.db.delete(entry._id);
    if (expired.length === 512) await ctx.scheduler.runAfter(0, internal.feedback.pruneActivity, {});
  },
});
