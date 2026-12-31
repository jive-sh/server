import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { ConvexHttpClient } from "convex/browser";
import { makeFunctionReference } from "convex/server";
import { api } from "../convex/_generated/api";
import { RENEWAL_STEP_MS, SESSION_MS } from "../convex/model/sessions";
import { sha256Hex } from "../convex/model/tokens";
import { directApproval, registerAccount } from "./support/accounts";
import {
  SERVER_DIR,
  TEST_CONNECTION_KEY,
  TIMEOUT,
  convex,
  generateGithubActionsJwks,
  initLocalDeployment,
  startDevServer,
  stopDevServers,
} from "./support/localBackend";
import { challengeIn, createSoftwarePasskey } from "./support/softwareAuthenticator";
import { firstOf, firstPageOf, maybe, present, printedText, refusal } from "./support/calls";
import { Option } from "effect";

/** Only the expired session fixture needs a direct import into the local backend. */
const SCRATCH_DIR = resolve(SERVER_DIR, ".test-end-to-end");

let client: ConvexHttpClient;

beforeAll(async () => {
  await initLocalDeployment({ GITHUB_ACTIONS_JWKS: (await generateGithubActionsJwks()).jwks, WEBSITE_DOMAIN: "jive.sh", CONNECTION_KEY: TEST_CONNECTION_KEY });
  client = new ConvexHttpClient((await startDevServer()).url);
  mkdirSync(SCRATCH_DIR, { recursive: true });
}, TIMEOUT);

afterAll(async () => {
  await stopDevServers();
  rmSync(SCRATCH_DIR, { recursive: true, force: true });
});

test(
  "a program can read passkeys and extend only its own live session",
  async () => {
    const passkey = await createSoftwarePasskey("jive.sh");
    const browser = await registerAccount(client, passkey);
    const listed = await client.query(api.keychain.list, { sessionToken: browser.sessionToken });
    const { passkeyId } = firstOf(listed.passkeys);

    // A program (jive login) opens a sign-in request; the person approves it with the passkey; the program claims it.
    const request = await client.action(api.signInRequests.open, {});
    expect(await client.action(api.signInRequests.claim, { requestId: request.requestId, claimSecret: request.claimSecret })).toEqual({ status: "pending" });
    const { options } = await client.action(api.auth.signInOptions, {});
    await client.action(api.auth.signIn, { challenge: challengeIn(options), response: await passkey.signIn(options), ...directApproval(request) });
    const claimedAt = Date.now();
    const claimed = await client.action(api.signInRequests.claim, { requestId: request.requestId, claimSecret: request.claimSecret });
    if (claimed.status !== "approved") throw new Error(`the approved request was not claimed: ${claimed.status}`);
    expect(claimed.expiresAt).toBeGreaterThanOrEqual(claimedAt + SESSION_MS - 5_000);
    expect(claimed.expiresAt).toBeLessThanOrEqual(Date.now() + SESSION_MS);
    const program = claimed.sessionToken;

    const current = await client.query(api.keychain.list, { sessionToken: program });
    expect(current.passkeys.map((key) => key.passkeyId)).toEqual([passkeyId]);
    expect((await present(client.query(api.accounts.me, { sessionToken: program }))).sessionExpiresAt).toBe(claimed.expiresAt);

    await Bun.sleep(1_500);
    const renamedAt = Date.now();
    await client.mutation(api.keychain.renamePasskey, { sessionToken: program, passkeyId, name: "Work" });
    const renamed = await client.query(api.keychain.list, { sessionToken: browser.sessionToken });
    expect(Option.fromUndefinedOr(firstOf(renamed.passkeys).name)).toEqual(Option.some("Work"));
    const extendedTo = (await present(client.query(api.accounts.me, { sessionToken: program }))).sessionExpiresAt;
    // A use 1.5 seconds after the last write moves the end less than a renewal step, so nothing is written.
    expect(extendedTo).toBe(claimed.expiresAt);
    expect(extendedTo).toBeGreaterThanOrEqual(renamedAt + SESSION_MS - RENEWAL_STEP_MS);
    expect((await present(client.query(api.accounts.me, { sessionToken: browser.sessionToken }))).sessionExpiresAt).toBe(browser.expiresAt);

    const accountId = printedText(
      await convex([
        "run",
        "--inline-query",
        `return (await ctx.db.query("accounts").withIndex("by_username", (q) => q.eq("username", ${JSON.stringify(browser.username)})).unique())._id`,
      ]),
    );
    const ended = `jive_ended-${crypto.randomUUID()}`;
    const now = Date.now();
    const rows = resolve(SCRATCH_DIR, "ended-session.jsonl");
    writeFileSync(
      rows,
      `${JSON.stringify({ accountId, tokenHash: await sha256Hex(ended), origin: "signInRequest", createdAt: now - 2 * SESSION_MS, expiresAt: now - 1_000 })}\n`,
    );
    await convex(["import", "--table", "sessions", "--append", "--yes", rows]);
    expect(await refusal(client.mutation(api.keychain.renamePasskey, { sessionToken: ended, passkeyId, name: "Expired" }))).toContain("no live session");
    expect(await refusal(client.query(api.keychain.list, { sessionToken: ended }))).toContain("no live session");
    expect(await maybe(client.query(api.accounts.me, { sessionToken: ended }))).toEqual(Option.none());
  },
  TIMEOUT,
);

/** How many rows an inline query's `take` finds on the local backend. */
const countOf = async (query: string) => Number(await convex(["run", "--inline-query", `return (await ctx.db.${query}.take(256)).length`]));

test(
  "a sign-up, a post and a comment each sent several times at the same moment are done once",
  async () => {
    const passkey = await createSoftwarePasskey("jive.sh");
    const { options } = await client.action(api.auth.registrationOptions, {});
    const signUp = { challenge: challengeIn(options), response: await passkey.register(options) };
    const calls = [1, 2, 3];
    const answers = await Promise.allSettled(calls.map(() => client.action(api.auth.register, signUp)));
    const { sessionToken, username } = firstOf(answers.flatMap((answer) => (answer.status === "fulfilled" ? [answer.value] : [])));
    expect(answers.filter(({ status }) => status === "fulfilled")).toHaveLength(1);
    expect(await refusal(client.action(api.auth.register, signUp))).toContain("already sent");
    expect(await countOf(`query("accounts").withIndex("by_username", (q) => q.eq("username", ${JSON.stringify(username)}))`)).toBe(1);
    expect(await countOf(`query("passkeys").withIndex("by_credential_id", (q) => q.eq("credentialId", ${JSON.stringify(passkey.credentialId)}))`)).toBe(1);

    const post = { sessionToken, section: "platform" as const, title: "Sent at once", body: "Some text", attemptId: crypto.randomUUID() };
    const posts = await Promise.all(calls.map(() => client.action(api.feedback.createPost, post)));
    expect(new Set(posts).size).toBe(1);
    const postId = firstOf(posts);
    const comment = { sessionToken, postId, body: "Some text", attemptId: crypto.randomUUID() };
    // Without skipQueue the client sends mutations one after another.
    const comments = await Promise.all(calls.map(() => client.mutation(api.feedback.createComment, comment, { skipQueue: true })));
    expect(new Set(comments).size).toBe(1);
    const shown = await client.query(api.feedback.listPosts, { sessionToken, section: "platform", paginationOpts: firstPageOf(50) });
    expect(shown.page.filter(({ canEdit }) => canEdit).map((entry) => entry.postId)).toEqual([postId]);
    const discussion = await client.query(api.feedback.listComments, { sessionToken, postId, paginationOpts: firstPageOf(50) });
    expect(discussion.page.map(({ commentId }) => commentId)).toEqual([firstOf(comments)]);
  },
  TIMEOUT,
);

test(
  "a live session has no personal SSH key lookup or signing endpoint",
  async () => {
    const { sessionToken } = await registerAccount(client, await createSoftwarePasskey("jive.sh"));
    await expect(client.query(makeFunctionReference<"query">("ssh:publicKey"), { sessionToken })).rejects.toThrow("Could not find public function");
    await expect(client.action(makeFunctionReference<"action">("ssh:sign"), { sessionToken, data: new ArrayBuffer(1) })).rejects.toThrow(
      "Could not find public function",
    );
  },
  TIMEOUT,
);
