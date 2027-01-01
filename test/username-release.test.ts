import { expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { Array as Arr, Option } from "effect";
import { api, internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { ONLY_AUTHOR } from "../convex/model/feedback";
import { optionalField } from "../convex/model/optionalField";
import { sha256Hex } from "../convex/model/tokens";
import schema from "../convex/schema";
import { firstOf, firstPageOf, present, refusal } from "./support/calls";

/**
 * Display username release, case-insensitive active uniqueness, compatibility with pre-existing historical
 * `usernames` rows, and immutable `accountId` ownership across memberships, sessions, passkeys, and feedback.
 */

const modules = {
  "../convex/_generated/api.js": () => import("../convex/_generated/api.js"),
  "../convex/accounts.ts": () => import("../convex/accounts"),
  "../convex/auth.ts": () => import("../convex/auth"),
  "../convex/feedback.ts": () => import("../convex/feedback"),
  "../convex/organizationMemberships.ts": () => import("../convex/organizationMemberships"),
  "../convex/organizations.ts": () => import("../convex/organizations"),
  "../convex/sessions.ts": () => import("../convex/sessions"),
};

const TAKEN = "That username is taken.";
const LATER = Date.now() + 24 * 60 * 60_000;

interface SeededAccount {
  readonly accountId: Id<"accounts">;
  readonly sessionToken: string;
  readonly credentialId: string;
  readonly webAuthnUserId: string;
}

function setup() {
  const t = convexTest(schema, modules);
  const seedAccount = (input: { readonly username: string; readonly chosenUsername?: string; readonly tag?: string }): Promise<SeededAccount> =>
    t.run(async ({ db }) => {
      const suffix = Option.getOrElse(Option.fromUndefinedOr(input.tag), () => input.username);
      const webAuthnUserId = `handle-${suffix}`;
      const credentialId = `cred-${suffix}`;
      const sessionToken = `session-${suffix}`;
      const accountId = await db.insert("accounts", {
        username: input.username,
        ...optionalField("chosenUsername", Option.fromUndefinedOr(input.chosenUsername)),
        webAuthnUserId,
        createdAt: Date.now(),
      });
      await db.insert("passkeys", { accountId, credentialId, publicKey: "public-key", createdAt: Date.now() });
      await db.insert("sessions", {
        accountId,
        tokenHash: await sha256Hex(sessionToken),
        origin: "browser",
        createdAt: Date.now(),
        expiresAt: LATER,
      });
      return { accountId, sessionToken, credentialId, webAuthnUserId };
    });
  const usernameRowsFor = (accountId: Id<"accounts">) =>
    t.run(async ({ db }) =>
      (
        await db
          .query("usernames")
          .withIndex("by_account", (q) => q.eq("accountId", accountId))
          .take(64)
      ).map(({ name }) => name),
    );
  return { t, seedAccount, usernameRowsFor };
}

test("pre-existing historical usernames rows are released immediately, cleaned up on reuse or switch, and never cap switches at ten", async () => {
  const { t, seedAccount, usernameRowsFor } = setup();
  const legacy = await seedAccount({ username: "legacy-signup", chosenUsername: "active-10" });
  const other = await seedAccount({ username: "other-signup" });
  const third = await seedAccount({ username: "third-signup" });

  // Simulate an account that held 10 permanent historical rows in `usernames` before this change.
  const historicalNames = Arr.makeBy(9, (index) => `hist-${index + 1}`);
  await t.run(async ({ db }) => {
    for (const name of [...historicalNames, "active-10"]) {
      await db.insert("usernames", { name, accountId: legacy.accountId });
    }
  });

  // Historical names and the old sign-up name are free even before the legacy account switches again.
  expect(await t.query(internal.auth.usernameTaken, { username: "hist-1" })).toBe(false);
  expect(await t.query(internal.auth.usernameTaken, { username: "HIST-1" })).toBe(false);
  expect(await t.query(internal.auth.usernameTaken, { username: "legacy-signup" })).toBe(false);
  expect(await t.query(internal.auth.usernameTaken, { username: "active-10" })).toBe(true);
  expect(await t.query(internal.auth.usernameTaken, { username: "ACTIVE-10" })).toBe(true);

  // Another account cannot take the legacy account's active username (case-insensitive).
  expect(await refusal(t.mutation(api.accounts.setUsername, { sessionToken: other.sessionToken, username: "ACTIVE-10" }))).toBe(TAKEN);

  // Another account can immediately claim a historical row and a third can claim the old sign-up name without affecting legacy's active name.
  expect(await t.mutation(api.accounts.setUsername, { sessionToken: other.sessionToken, username: "Hist-1" })).toEqual({ username: "hist-1" });
  expect(await t.mutation(api.accounts.setUsername, { sessionToken: third.sessionToken, username: "legacy-signup" })).toEqual({
    username: "legacy-signup",
  });
  expect(await present(t.query(api.accounts.me, { sessionToken: legacy.sessionToken }))).toMatchObject({ username: "active-10" });
  expect(await usernameRowsFor(other.accountId)).toEqual(["hist-1"]);
  expect(await usernameRowsFor(third.accountId)).toEqual(["legacy-signup"]);

  // The legacy account switches past the old 10-name cap; its stale historical rows are deleted while other accounts' rows stay intact.
  expect(await t.mutation(api.accounts.setUsername, { sessionToken: legacy.sessionToken, username: "brand-new-11" })).toEqual({
    username: "brand-new-11",
  });
  expect(await usernameRowsFor(legacy.accountId)).toEqual(["brand-new-11"]);
  expect(await usernameRowsFor(other.accountId)).toEqual(["hist-1"]);
  expect(await usernameRowsFor(third.accountId)).toEqual(["legacy-signup"]);
  expect(await t.query(internal.auth.usernameTaken, { username: "active-10" })).toBe(false);

  // Calling setUsername with its own current username (any case) succeeds and keeps one clean row.
  expect(await t.mutation(api.accounts.setUsername, { sessionToken: legacy.sessionToken, username: "BRAND-NEW-11" })).toEqual({
    username: "brand-new-11",
  });
  expect(await usernameRowsFor(legacy.accountId)).toEqual(["brand-new-11"]);
});

test("switching more than ten times releases every previous name and retains only one active usernames row", async () => {
  const { t, seedAccount, usernameRowsFor } = setup();
  const account = await seedAccount({ username: "initial-handle" });
  const names = Arr.makeBy(15, (index) => `switched-${index + 1}`);
  for (const name of names) {
    expect(await t.mutation(api.accounts.setUsername, { sessionToken: account.sessionToken, username: name })).toEqual({ username: name });
  }
  expect(await usernameRowsFor(account.accountId)).toEqual(["switched-15"]);
  for (const released of ["initial-handle", ...names.slice(0, -1)]) {
    expect(await t.query(internal.auth.usernameTaken, { username: released })).toBe(false);
  }
  expect(await t.query(internal.auth.usernameTaken, { username: "switched-15" })).toBe(true);
});

test("active sign-up username collisions are rejected even when an earlier account had the same sign-up username before switching away", async () => {
  const { t, seedAccount } = setup();
  const earlier = await seedAccount({ username: "shared-signup", tag: "earlier" });
  await t.mutation(api.accounts.setUsername, { sessionToken: earlier.sessionToken, username: "moved-away" });

  // A later sign-up draws the released handle as its `accounts.username` with no `chosenUsername`.
  const newer = await seedAccount({ username: "shared-signup", tag: "newer" });
  const third = await seedAccount({ username: "third-user", tag: "third" });

  expect(await t.query(internal.auth.usernameTaken, { username: "shared-signup" })).toBe(true);
  expect(await t.query(internal.auth.usernameTaken, { username: "SHARED-SIGNUP" })).toBe(true);
  expect(await refusal(t.mutation(api.accounts.setUsername, { sessionToken: third.sessionToken, username: "shared-signup" }))).toBe(TAKEN);
  expect(await refusal(t.mutation(api.accounts.setUsername, { sessionToken: third.sessionToken, username: "SHARED-SIGNUP" }))).toBe(TAKEN);

  // Adding by username resolves to the current active holder (`newer`), not the earlier account.
  await t.run(async ({ db }) => {
    const organizationId = await db.insert("organizations", { name: "acme", seeded: true, membershipsInitialized: true });
    await db.insert("organizationMemberships", { organizationId, accountId: third.accountId, role: "owner" });
  });
  const added = await t.mutation(api.organizationMemberships.add, {
    sessionToken: third.sessionToken,
    name: "acme",
    username: "shared-signup",
    role: "member",
  });
  expect(added).toEqual({ accountId: newer.accountId, username: "shared-signup" });

  // Once `newer` switches away, `shared-signup` becomes available again.
  await t.mutation(api.accounts.setUsername, { sessionToken: newer.sessionToken, username: "newer-renamed" });
  expect(await t.mutation(api.accounts.setUsername, { sessionToken: third.sessionToken, username: "shared-signup" })).toEqual({
    username: "shared-signup",
  });
});

test("memberships, sessions, passkeys, and feedback remain keyed by immutable accountId and display current usernames after release and reclaim", async () => {
  const { t, seedAccount } = setup();
  const alice = await seedAccount({ username: "alice-orig" });
  const bob = await seedAccount({ username: "bob-orig" });

  await t.mutation(api.accounts.setUsername, { sessionToken: alice.sessionToken, username: "alpha" });
  await t.run(async ({ db }) => {
    const organizationId = await db.insert("organizations", { name: "acme", seeded: true, membershipsInitialized: true });
    await db.insert("organizationMemberships", { organizationId, accountId: alice.accountId, role: "owner" });
  });

  const postId = await t.action(api.feedback.createPost, {
    sessionToken: alice.sessionToken,
    section: "platform",
    title: "Feedback title",
    body: "Feedback body",
  });
  await t.mutation(api.feedback.createComment, {
    sessionToken: alice.sessionToken,
    postId,
    body: "First comment",
  });

  // Alice switches to `alpha-new`, and Bob immediately claims `alpha`.
  expect(await t.mutation(api.accounts.setUsername, { sessionToken: alice.sessionToken, username: "alpha-new" })).toEqual({ username: "alpha-new" });
  expect(await t.mutation(api.accounts.setUsername, { sessionToken: bob.sessionToken, username: "alpha" })).toEqual({ username: "alpha" });

  // Account, session, and passkey views show each account's current username while keeping immutable IDs and passkeys.
  expect(await present(t.query(api.accounts.me, { sessionToken: alice.sessionToken }))).toMatchObject({
    username: "alpha-new",
    passkeys: [{ credentialId: alice.credentialId }],
  });
  expect(await present(t.query(api.accounts.me, { sessionToken: bob.sessionToken }))).toMatchObject({
    username: "alpha",
    passkeys: [{ credentialId: bob.credentialId }],
  });
  expect(await present(t.mutation(api.sessions.renew, { sessionToken: alice.sessionToken }))).toMatchObject({ username: "alpha-new" });
  expect(await present(t.mutation(api.sessions.renew, { sessionToken: bob.sessionToken }))).toMatchObject({ username: "alpha" });
  expect(await present(t.mutation(internal.auth.accountOfSession, { sessionToken: alice.sessionToken }))).toMatchObject({
    accountId: alice.accountId,
    username: "alpha-new",
    webAuthnUserId: alice.webAuthnUserId,
    credentialIds: [alice.credentialId],
  });
  expect(await present(t.mutation(internal.auth.accountOfSession, { sessionToken: bob.sessionToken }))).toMatchObject({
    accountId: bob.accountId,
    username: "alpha",
    webAuthnUserId: bob.webAuthnUserId,
    credentialIds: [bob.credentialId],
  });

  // Organization membership stays with Alice (`accountId`), displays `alpha-new`, and grants Bob no access.
  expect(await t.query(api.organizationMemberships.list, { sessionToken: alice.sessionToken, name: "acme" })).toEqual({
    role: "owner",
    users: [{ accountId: alice.accountId, username: "alpha-new", role: "owner", you: true }],
  });
  expect(await refusal(t.query(api.organizationMemberships.list, { sessionToken: bob.sessionToken, name: "acme" }))).toBe(
    "This organization is unavailable to this account.",
  );
  // Adding `alpha` adds Bob (its current active holder), not Alice.
  expect(await t.mutation(api.organizationMemberships.add, { sessionToken: alice.sessionToken, name: "acme", username: "alpha", role: "member" })).toEqual({
    accountId: bob.accountId,
    username: "alpha",
  });

  // Feedback posts and comments display Alice's current username and keep authorship tied to Alice's `accountId`.
  const postsForAlice = await t.query(api.feedback.listPosts, { sessionToken: alice.sessionToken, section: "platform", paginationOpts: firstPageOf(10) });
  expect(firstOf(postsForAlice.page)).toMatchObject({ postId, author: { username: "alpha-new" }, canEdit: true, canRemove: true });
  const postsForBob = await t.query(api.feedback.listPosts, { sessionToken: bob.sessionToken, section: "platform", paginationOpts: firstPageOf(10) });
  expect(firstOf(postsForBob.page)).toMatchObject({ postId, author: { username: "alpha-new" }, canEdit: false, canRemove: false });
  const commentsForBob = await t.query(api.feedback.listComments, { sessionToken: bob.sessionToken, postId, paginationOpts: firstPageOf(10) });
  expect(firstOf(commentsForBob.page)).toMatchObject({ author: { username: "alpha-new" }, canEdit: false, canRemove: false });

  const bobEdit = t.action(api.feedback.editPost, { sessionToken: bob.sessionToken, postId, title: "Hijacked", body: "Nope" });
  expect(await refusal(bobEdit)).toBe(ONLY_AUTHOR);
  await t.action(api.feedback.editPost, { sessionToken: alice.sessionToken, postId, title: "Updated by Alice", body: "Still hers" });
  const updatedPosts = await t.query(api.feedback.listPosts, { sessionToken: bob.sessionToken, section: "platform", paginationOpts: firstPageOf(10) });
  expect(firstOf(updatedPosts.page)).toMatchObject({ postId, title: "Updated by Alice", author: { username: "alpha-new" } });
});
