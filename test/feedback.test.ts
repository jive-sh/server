import { expect, setSystemTime, test } from "bun:test";
import { convexTest } from "convex-test";
import { api, internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { FEEDBACK_LIMITS, FEEDBACK_WINDOW_MS, MISSING_FEEDBACK, ONLY_AUTHOR, ONLY_AUTHOR_OR_MODERATOR } from "../convex/model/feedback";
import { attemptIdLimit, commentLimit, postLimit, titleLimit } from "../convex/model/feedbackValues";
import { NOT_SIGNED_IN } from "../convex/model/sessions";
import { sha256Hex } from "../convex/model/tokens";
import schema from "../convex/schema";
import { emptyResponse, firstOf, firstPageOf, nthOf, present, refusal, rememberVariables, withNulls } from "./support/calls";
import { Array as Arr, Option, Schema } from "effect";

const refs = api.feedback;
const modules = {
  "../convex/_generated/api.js": () => import("../convex/_generated/api.js"),
  "../convex/feedback.ts": () => import("../convex/feedback"),
};
const page = firstPageOf(20);
const platform = { section: "platform", title: "A title", body: "Some text" } as const;

/** A post's package as an edit sends it: null clears it. */
const encodePackageName = Schema.encodeSync(Schema.Struct({ packageName: Schema.OptionFromNullOr(Schema.String) }));

async function fixture() {
  const t = convexTest(schema, modules);
  const makeAccount = (sessionToken: string) =>
    t.run(async ({ db }) => {
      const createdAt = Date.now();
      const accountId = await db.insert("accounts", { username: sessionToken, webAuthnUserId: sessionToken, createdAt });
      const sessionId = await db.insert("sessions", {
        accountId,
        tokenHash: await sha256Hex(sessionToken),
        origin: "browser",
        createdAt,
        expiresAt: createdAt + 24 * FEEDBACK_WINDOW_MS,
      });
      return { accountId, sessionToken, sessionId };
    });
  const author = await makeAccount("alice");
  const reader = await makeAccount("reader");
  const moderator = await makeAccount("moderator");
  const member = await makeAccount("member");
  const ownerElsewhere = await makeAccount("owner-elsewhere");
  await t.run(async ({ db }) => {
    const jive = await db.insert("organizations", { name: "jive-sh", seeded: true });
    const other = await db.insert("organizations", { name: "other", seeded: true });
    await db.insert("organizationMemberships", { organizationId: jive, accountId: moderator.accountId, role: "owner" });
    await db.insert("organizationMemberships", { organizationId: jive, accountId: member.accountId, role: "member" });
    await db.insert("organizationMemberships", { organizationId: other, accountId: ownerElsewhere.accountId, role: "owner" });
  });
  function read(sessionToken = reader.sessionToken, paginationOpts = page) {
    return t.query(refs.listPosts, { sessionToken, section: "platform", paginationOpts });
  }
  return { t, author, reader, moderator, member, ownerElsewhere, makeAccount, read };
}

test("an account is required on every read and write", async () => {
  const { t, author, read } = await fixture();
  const sessionToken = "unknown";
  const postId = await t.action(refs.createPost, { ...platform, sessionToken: author.sessionToken });
  const commentId = await t.mutation(refs.createComment, { postId, body: "A comment", sessionToken: author.sessionToken });
  const calls = [
    () => read(sessionToken),
    () => t.query(refs.listComments, { postId, sessionToken, paginationOpts: page }),
    () => t.action(refs.createPost, { ...platform, sessionToken }),
    () => t.action(refs.editPost, { sessionToken, postId, title: "Edited", body: "Edited" }),
    () => t.mutation(refs.deletePost, { sessionToken, postId }),
    () => t.mutation(refs.votePost, { sessionToken, postId, vote: 1 }),
    () => t.mutation(refs.createComment, { sessionToken, postId, body: "A comment" }),
    () => t.mutation(refs.editComment, { sessionToken, commentId, body: "Edited" }),
    () => t.mutation(refs.deleteComment, { sessionToken, commentId }),
    () => t.mutation(refs.voteComment, { sessionToken, commentId, vote: -1 }),
  ];
  for (const call of calls) expect(await refusal(call())).toBe(NOT_SIGNED_IN);
  await t.run(({ db }) => db.patch(author.sessionId, { revokedAt: Date.now() }));
  expect(await refusal(read(author.sessionToken))).toBe(NOT_SIGNED_IN);
});

test("each section has its own paged reads; text is stored as typed and comments are oldest first", async () => {
  const { t, author, reader, read, makeAccount } = await fixture();
  const { sessionToken } = author;
  const title = "   Is this right?\n";
  const body = "  One line.\n\n<em>Second line.</em> https://example.com\t ";
  const first = await t.action(refs.createPost, { ...platform, title, body, sessionToken });
  const second = await t.action(refs.createPost, { ...platform, sessionToken });
  const third = await t.action(refs.createPost, { ...platform, sessionToken });
  const firstPage = await read(reader.sessionToken, firstPageOf(1));
  expect(firstPage.page.map(({ postId }) => postId)).toEqual([third]);
  const secondPage = await t.query(refs.listPosts, {
    sessionToken: reader.sessionToken,
    section: "platform",
    paginationOpts: { cursor: firstPage.continueCursor, numItems: 2 },
  });
  expect(secondPage.page.map(({ postId }) => postId)).toEqual([second, first]);
  expect(nthOf(secondPage.page, 1)).toMatchObject({ title, body, author: { username: "alice" }, canEdit: false, canRemove: false });
  expect(await present(t.run(({ db }) => db.get(first)))).toMatchObject({ title, body });
  for (const section of ["workflows", "connectors", "abstractions"] as const) {
    const sectionAuthor = await makeAccount(section);
    const postId = await t.action(refs.createPost, { ...platform, section, sessionToken: sectionAuthor.sessionToken });
    const shown = await t.query(refs.listPosts, { sessionToken: reader.sessionToken, section, paginationOpts: page });
    expect(shown.page).toMatchObject([{ postId, section }]);
  }
  const older = await t.mutation(refs.createComment, { postId: first, body, sessionToken });
  const newer = await t.mutation(refs.createComment, { postId: first, body: "New", sessionToken: reader.sessionToken });
  const olderPage = await t.query(refs.listComments, { postId: first, sessionToken, paginationOpts: firstPageOf(1) });
  expect(olderPage.page).toMatchObject([{ commentId: older, body }]);
  const newerPage = await t.query(refs.listComments, { postId: first, sessionToken, paginationOpts: { cursor: olderPage.continueCursor, numItems: 1 } });
  expect(newerPage.page).toMatchObject([{ commentId: newer, body: "New" }]);
});

test("only authors edit; authors and jive-sh owners remove posts and comments", async () => {
  const { t, author, reader, member, ownerElsewhere, moderator, read } = await fixture();
  const postId = await t.action(refs.createPost, { ...platform, sessionToken: author.sessionToken });
  const commentId = await t.mutation(refs.createComment, { postId, sessionToken: reader.sessionToken, body: "Original" });
  for (const { sessionToken } of [reader, member, ownerElsewhere, moderator]) {
    expect(await refusal(t.action(refs.editPost, { sessionToken, postId, title: "Edited", body: "Edited" }))).toBe(ONLY_AUTHOR);
    expect(await refusal(t.mutation(internal.feedback.updatePost, { sessionToken, postId, title: "Edited", body: "Edited" }))).toBe(ONLY_AUTHOR);
  }
  for (const { sessionToken } of [author, member, ownerElsewhere, moderator]) {
    expect(await refusal(t.mutation(refs.editComment, { sessionToken, commentId, body: "Altered" }))).toBe(ONLY_AUTHOR);
  }
  for (const { sessionToken } of [member, ownerElsewhere]) {
    expect(await refusal(t.mutation(refs.deletePost, { sessionToken, postId }))).toBe(ONLY_AUTHOR_OR_MODERATOR);
    expect(await refusal(t.mutation(refs.deleteComment, { sessionToken, commentId }))).toBe(ONLY_AUTHOR_OR_MODERATOR);
  }
  await t.action(refs.editPost, { sessionToken: author.sessionToken, postId, title: " Edited ", body: " Edited body " });
  await t.mutation(refs.editComment, { sessionToken: reader.sessionToken, commentId, body: " Edited comment " });
  expect((await read(moderator.sessionToken)).page).toMatchObject([
    {
      title: " Edited ",
      body: " Edited body ",
      editedAt: expect.any(Number),
      canEdit: false,
      canRemove: true,
    },
  ]);
  const comments = (sessionToken: string) => t.query(refs.listComments, { sessionToken, postId, paginationOpts: page });
  expect((await comments(reader.sessionToken)).page).toMatchObject([
    { body: " Edited comment ", editedAt: expect.any(Number), canEdit: true, canRemove: true },
  ]);
  await t.mutation(refs.deleteComment, { sessionToken: moderator.sessionToken, commentId });
  expect((await comments(reader.sessionToken)).page).toEqual([]);
  const ownComment = await t.mutation(refs.createComment, { sessionToken: reader.sessionToken, postId, body: "Mine" });
  await t.mutation(refs.deleteComment, { sessionToken: reader.sessionToken, commentId: ownComment });
  await t.mutation(refs.deletePost, { sessionToken: author.sessionToken, postId });
  expect(await refusal(comments(reader.sessionToken))).toBe(MISSING_FEEDBACK);
  expect(await refusal(t.mutation(refs.votePost, { postId, sessionToken: reader.sessionToken, vote: 1 }))).toBe(MISSING_FEEDBACK);
  const other = await t.action(refs.createPost, { ...platform, sessionToken: reader.sessionToken });
  await t.mutation(refs.deletePost, { sessionToken: moderator.sessionToken, postId: other });
  expect((await read()).page).toEqual([]);
});

test("racing votes count once per account, can flip or clear, and sort posts by score", async () => {
  const { t, author, reader, moderator, read } = await fixture();
  const postId = await t.action(refs.createPost, { ...platform, sessionToken: author.sessionToken });
  const later = await t.action(refs.createPost, { ...platform, sessionToken: author.sessionToken });
  const commentId = await t.mutation(refs.createComment, { sessionToken: author.sessionToken, postId, body: "One comment" });
  for (const vote of [
    (sessionToken: string, vote: -1 | 0 | 1) => t.mutation(refs.votePost, { postId, sessionToken, vote }),
    (sessionToken: string, vote: -1 | 0 | 1) => t.mutation(refs.voteComment, { commentId, sessionToken, vote }),
  ]) {
    const { sessionToken } = author;
    await Promise.all([vote(sessionToken, 1), vote(sessionToken, 1), vote(reader.sessionToken, 1), vote(moderator.sessionToken, -1)]);
    expect(await vote(sessionToken, 1)).toEqual({ score: 1, myVote: 1 });
    expect(await vote(moderator.sessionToken, 1)).toEqual({ score: 3, myVote: 1 });
    expect(await vote(reader.sessionToken, 0)).toEqual({ score: 2, myVote: 0 });
    expect(await vote(reader.sessionToken, 0)).toEqual({ score: 2, myVote: 0 });
  }
  expect((await read(author.sessionToken)).page).toMatchObject([
    { postId, score: 2, myVote: 1 },
    { postId: later, score: 0, myVote: 0 },
  ]);
  expect((await t.query(refs.listComments, { sessionToken: reader.sessionToken, postId, paginationOpts: page })).page).toMatchObject([
    { commentId, score: 2, myVote: 0 },
  ]);
});

test("posts and comments have independent hourly limits, unaffected by removing a post", async () => {
  const now = Date.now();
  setSystemTime(now);
  try {
    const { t, author, reader } = await fixture();
    const { sessionToken } = author;
    const posts: Id<"feedbackPosts">[] = [];
    for (let i = 0; i < FEEDBACK_LIMITS.post; i += 1) posts.push(await t.action(refs.createPost, { ...platform, sessionToken }));
    await t.mutation(refs.deletePost, { postId: firstOf(posts), sessionToken });
    expect(await refusal(t.action(refs.createPost, { ...platform, sessionToken }))).toContain("hourly limit");
    const postId = nthOf(posts, 1);
    const makeComment = (sessionToken: string) => t.mutation(refs.createComment, { postId, body: "Some text", sessionToken });
    for (let i = 0; i < FEEDBACK_LIMITS.comment; i += 1) await makeComment(sessionToken);
    expect(await refusal(makeComment(sessionToken))).toContain("hourly limit");
    await makeComment(reader.sessionToken);
    await t.action(refs.createPost, { ...platform, sessionToken: reader.sessionToken });
    setSystemTime(now + FEEDBACK_WINDOW_MS + 1000);
    await t.action(refs.createPost, { ...platform, sessionToken });
    await makeComment(sessionToken);
  } finally {
    setSystemTime();
  }
});

test("a post and a comment sent again with their attempt ID, also at the same moment, are made once and counted once", async () => {
  const { t, author, read } = await fixture();
  const { sessionToken } = author;
  const post = () => t.action(refs.createPost, { ...platform, sessionToken, attemptId: "one" });
  const postId = firstOf(await Promise.all([post(), post()]));
  expect(await post()).toBe(postId);
  expect((await read()).page.map((shown) => shown.postId)).toEqual([postId]);
  // The same ID on a comment names another attempt than on a post.
  const comment = () => t.mutation(refs.createComment, { postId, body: "A comment", sessionToken, attemptId: "one" });
  const commentId = firstOf(await Promise.all([comment(), comment()]));
  expect(await comment()).toBe(commentId);
  const { page: comments } = await t.query(refs.listComments, { postId, sessionToken, paginationOpts: page });
  expect(comments.map((shown) => shown.commentId)).toEqual([commentId]);
  const counted = await t.run(({ db }) => db.query("feedbackActivity").withIndex("by_time").take(256));
  expect(counted.map(({ kind }) => kind)).toEqual(["post", "comment"]);
  // One removed meanwhile isn't posted again.
  await t.mutation(refs.deletePost, { sessionToken, postId });
  expect(await post()).toBe(postId);
  expect((await read()).page).toEqual([]);
});

test("a call without an attempt ID, or with another one, posts each time", async () => {
  const { t, author, read } = await fixture();
  const { sessionToken } = author;
  const attempts = [Option.none<string>(), Option.none<string>(), Option.some("one"), Option.some("two")].map(
    Option.match({ onNone: () => ({}), onSome: (attemptId: string) => ({ attemptId }) }),
  );
  const posts: Id<"feedbackPosts">[] = [];
  for (const attempt of attempts) posts.push(await t.action(refs.createPost, { ...platform, ...attempt, sessionToken }));
  expect(new Set(posts).size).toBe(attempts.length);
  const postId = firstOf(posts);
  const comments: Id<"feedbackComments">[] = [];
  for (const attempt of attempts) comments.push(await t.mutation(refs.createComment, { postId, body: "Some text", ...attempt, sessionToken }));
  expect(new Set(comments).size).toBe(attempts.length);
  expect((await read()).page).toHaveLength(attempts.length);
});

test("an attempt ID is its account's own, and tells nobody else of what it made", async () => {
  const { t, author, reader } = await fixture();
  const postBy = (sessionToken: string) => t.action(refs.createPost, { ...platform, sessionToken, attemptId: "one" });
  const postId = await postBy(author.sessionToken);
  const commentBy = (sessionToken: string) => t.mutation(refs.createComment, { postId, body: "Some text", sessionToken, attemptId: "one" });
  const commentId = await commentBy(author.sessionToken);
  const theirPost = await postBy(reader.sessionToken);
  const theirComment = await commentBy(reader.sessionToken);
  expect(theirPost).not.toBe(postId);
  expect(theirComment).not.toBe(commentId);
  expect(await present(t.run(({ db }) => db.get(theirPost)))).toMatchObject({ authorId: reader.accountId });
  expect(await present(t.run(({ db }) => db.get(theirComment)))).toMatchObject({ authorId: reader.accountId });
  await t.run(({ db }) => db.patch(author.sessionId, { revokedAt: Date.now() }));
  for (const sessionToken of [author.sessionToken, "unknown"]) {
    expect(await refusal(postBy(sessionToken))).toBe(NOT_SIGNED_IN);
    expect(await refusal(commentBy(sessionToken))).toBe(NOT_SIGNED_IN);
  }
});

test("at the hourly limit a repeat still gets its first answer, and a new attempt is refused", async () => {
  const { t, author } = await fixture();
  const { sessionToken } = author;
  const post = (attemptId: string) => t.action(refs.createPost, { ...platform, sessionToken, attemptId });
  const posts: Id<"feedbackPosts">[] = [];
  for (let i = 0; i < FEEDBACK_LIMITS.post; i += 1) posts.push(await post(`attempt ${i}`));
  expect(await post("attempt 0")).toBe(firstOf(posts));
  expect(await refusal(post("new"))).toContain("hourly limit");
  const postId = firstOf(posts);
  const comment = (attemptId: string) => t.mutation(refs.createComment, { postId, body: "Some text", sessionToken, attemptId });
  const comments: Id<"feedbackComments">[] = [];
  for (let i = 0; i < FEEDBACK_LIMITS.comment; i += 1) comments.push(await comment(`attempt ${i}`));
  expect(await comment("attempt 0")).toBe(firstOf(comments));
  expect(await refusal(comment("new"))).toContain("hourly limit");
});

test("a repeat is checked as a first call is, and an attempt ID is refused blank or too long", async () => {
  const { t, author } = await fixture();
  const { sessionToken } = author;
  const post = { ...platform, sessionToken, attemptId: "one" };
  const postId = await t.action(refs.createPost, post);
  const comment = { postId, body: "Some text", sessionToken, attemptId: "one" };
  await t.mutation(refs.createComment, comment);
  expect(await refusal(t.action(refs.createPost, { ...post, title: " " }))).toContain("Title");
  expect(await refusal(t.mutation(internal.feedback.insertPost, { ...post, body: " " }))).toContain("Post");
  expect(await refusal(t.action(refs.createPost, { ...post, packageName: "package" }))).toContain("Platform");
  expect(await refusal(t.mutation(refs.createComment, { ...comment, body: " " }))).toContain("Comment");
  for (const attemptId of [" ", "a".repeat(attemptIdLimit + 1)]) {
    expect(await refusal(t.action(refs.createPost, { ...post, attemptId }))).toContain("Attempt ID");
    expect(await refusal(t.mutation(refs.createComment, { ...comment, attemptId }))).toContain("Attempt ID");
  }
  await t.mutation(refs.deletePost, { sessionToken, postId });
  expect(await refusal(t.mutation(refs.createComment, comment))).toBe(MISSING_FEEDBACK);
});

test("an attempt ID is remembered for an hour, and then deleted with its activity", async () => {
  const now = Date.now();
  setSystemTime(now);
  try {
    const { t, author } = await fixture();
    const post = () => t.action(refs.createPost, { ...platform, sessionToken: author.sessionToken, attemptId: "one" });
    const activity = () => t.run(({ db }) => db.query("feedbackActivity").withIndex("by_time").take(256));
    const postId = await post();
    expect(await activity()).toMatchObject([{ kind: "post", attempt: { id: "one", made: postId } }]);
    setSystemTime(now + FEEDBACK_WINDOW_MS - 1000);
    await t.mutation(internal.feedback.pruneActivity, {});
    expect(await post()).toBe(postId);
    setSystemTime(now + FEEDBACK_WINDOW_MS + 1000);
    await t.mutation(internal.feedback.pruneActivity, {});
    expect(await activity()).toEqual([]);
    expect(await post()).not.toBe(postId);
  } finally {
    setSystemTime();
  }
});

test("blank and overlength text is refused on creation and edit", async () => {
  const { t, author } = await fixture();
  const { sessionToken } = author;
  const postId = await t.action(refs.createPost, { ...platform, sessionToken });
  const commentId = await t.mutation(refs.createComment, { postId, body: "Some text", sessionToken });
  for (const { title, body, label } of [
    { title: "  ", body: platform.body, label: "Title" },
    { title: "t".repeat(titleLimit + 1), body: platform.body, label: "Title" },
    { title: platform.title, body: "  ", label: "Post" },
    { title: platform.title, body: "p".repeat(postLimit + 1), label: "Post" },
  ]) {
    expect(await refusal(t.action(refs.createPost, { ...platform, title, body, sessionToken }))).toContain(label);
    expect(await refusal(t.action(refs.editPost, { postId, title, body, sessionToken }))).toContain(label);
  }
  for (const body of ["  ", "c".repeat(commentLimit + 1)]) {
    expect(await refusal(t.mutation(refs.createComment, { postId, body, sessionToken }))).toContain("Comment");
    expect(await refusal(t.mutation(refs.editComment, { commentId, body, sessionToken }))).toContain("Comment");
  }
});

test("non-Platform sections may name one real public npm package, checked before writing", async () => {
  const requests: string[] = [];
  const npm = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      expect(request.headers.has("authorization")).toBe(false);
      const path = new URL(request.url).pathname;
      const name = decodeURIComponent(path.replace(/^\//, "").replace(/\/latest$/, ""));
      requests.push(name);
      if (name === "registry-error") return emptyResponse(503);
      if (name === "missing") return emptyResponse(404);
      if (name === "private") return emptyResponse(401);
      return Response.json({ name, version: "1.0.0" });
    },
  });
  const restoreVariables = rememberVariables(["FEEDBACK_NPM_REGISTRY_URL"]);
  process.env["FEEDBACK_NPM_REGISTRY_URL"] = npm.url.href;
  try {
    const { t, author, reader } = await fixture();
    const { sessionToken } = author;
    const create = (section: "platform" | "workflows" | "connectors" | "abstractions", packageName: string, token = sessionToken) =>
      t.action(refs.createPost, { ...platform, section, packageName, sessionToken: token });
    expect(await refusal(create("platform", "package"))).toContain("Platform");
    expect(await refusal(create("workflows", "package", "unknown"))).toBe(NOT_SIGNED_IN);
    expect(await refusal(create("workflows", "../path"))).toContain("package");
    expect(requests).toHaveLength(0);
    for (const packageName of ["missing", "private"]) expect(await refusal(create("workflows", packageName))).toContain("not found");
    expect(await refusal(create("workflows", "registry-error"))).toContain("could not verify");
    for (const section of ["workflows", "connectors", "abstractions"] as const) {
      const packageName = "@org/example";
      const postId = await create(section, packageName);
      const list = () => t.query(refs.listPosts, { section, sessionToken: reader.sessionToken, paginationOpts: page });
      const count = requests.length;
      expect(
        await refusal(
          t.action(refs.editPost, { title: platform.title, body: platform.body, postId, packageName: "replacement", sessionToken: reader.sessionToken }),
        ),
      ).toBe(ONLY_AUTHOR);
      expect(requests).toHaveLength(count);
      expect((await list()).page).toMatchObject([{ postId, packageName }]);
      await t.action(refs.editPost, { postId, title: platform.title, body: platform.body, sessionToken });
      expect(Option.getOrThrow(Option.fromNullishOr(firstOf((await list()).page).packageName))).toBe(packageName);
      await t.action(refs.editPost, { postId, title: platform.title, body: platform.body, ...encodePackageName({ packageName: Option.none() }), sessionToken });
      expect(Option.flatMapNullishOr(Arr.get((await list()).page, 0), (found) => found.packageName)).toEqual(Option.none());
    }
  } finally {
    restoreVariables();
    npm.stop(true);
  }
});

test("deleting an account removes its public authorship while keeping the discussion and votes", async () => {
  const { t, author, reader, read } = await fixture();
  const { sessionToken } = author;
  const postId = await t.action(refs.createPost, { ...platform, sessionToken });
  const commentId = await t.mutation(refs.createComment, { postId, body: "The discussion", sessionToken });
  await t.mutation(refs.votePost, { postId, sessionToken: reader.sessionToken, vote: 1 });
  await t.run(({ db }) => db.delete(author.accountId));
  expect(await refusal(read(sessionToken))).toBe(NOT_SIGNED_IN);
  expect((await read()).page).toMatchObject([{ postId, ...withNulls({ author: Option.none() }), score: 1, body: platform.body }]);
  expect((await t.query(refs.listComments, { postId, sessionToken: reader.sessionToken, paginationOpts: page })).page).toMatchObject([
    { commentId, ...withNulls({ author: Option.none() }), body: "The discussion" },
  ]);
});
