import { v, type Infer } from "convex/values";

export const feedbackSection = v.union(v.literal("platform"), v.literal("workflows"), v.literal("connectors"), v.literal("abstractions"));
export type FeedbackSection = Infer<typeof feedbackSection>;
export const feedbackVote = v.union(v.literal(-1), v.literal(0), v.literal(1));
export const activeFeedbackVote = v.union(v.literal(-1), v.literal(1));
export const feedbackTarget = v.union(v.id("feedbackPosts"), v.id("feedbackComments"));
export const feedbackKind = v.union(v.literal("post"), v.literal("comment"));

export const titleLimit = 160;
export const postLimit = 8000;
export const commentLimit = 4000;
export const attemptIdLimit = 64;

const presentation = {
  body: v.string(),
  createdAt: v.number(),
  editedAt: v.union(v.number(), v.null()),
  author: v.union(v.object({ username: v.string() }), v.null()),
  score: v.number(),
  myVote: feedbackVote,
  canEdit: v.boolean(),
  canRemove: v.boolean(),
};

export const feedbackPost = v.object({
  ...presentation,
  postId: v.id("feedbackPosts"),
  section: feedbackSection,
  title: v.string(),
  packageName: v.union(v.string(), v.null()),
});

export const feedbackComment = v.object({
  ...presentation,
  commentId: v.id("feedbackComments"),
  postId: v.id("feedbackPosts"),
});
