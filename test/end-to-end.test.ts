import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { ConvexHttpClient } from "convex/browser";
import { ConvexError } from "convex/values";
import { api } from "../convex/_generated/api";
import { SESSION_MS } from "../convex/model/sessions";
import { sha256Hex } from "../convex/model/tokens";
import { directApproval, registerAccount } from "./support/accounts";
import { SERVER_DIR, TEST_CONNECTION_KEY, TIMEOUT, convex, generateGithubActionsJwks, initLocalDeployment, startDevServer, type DevServer } from "./support/localBackend";
import { createSoftwarePasskey } from "./support/softwareAuthenticator";

/** The fixture imports a session past its expiry to exercise refusal without waiting a day. */
const SCRATCH_DIR = resolve(SERVER_DIR, ".test-end-to-end");

let devServer: DevServer | undefined;
let client: ConvexHttpClient;

beforeAll(async () => {
  await initLocalDeployment({ GITHUB_ACTIONS_JWKS: (await generateGithubActionsJwks()).jwks, WEBSITE_DOMAIN: "jive.sh", CONNECTION_KEY: TEST_CONNECTION_KEY });
  devServer = await startDevServer();
  client = new ConvexHttpClient(devServer.url);
  mkdirSync(SCRATCH_DIR, { recursive: true });
}, TIMEOUT);

afterAll(async () => {
  await devServer?.stop();
  rmSync(SCRATCH_DIR, { recursive: true, force: true });
});

async function refusal(call: Promise<unknown>): Promise<string> {
  const error = await call.then(() => undefined, (cause: unknown) => cause);
  expect(error).toBeInstanceOf(ConvexError);
  return String((error as ConvexError<string>).data);
}

test("a program signed in by passkey can renew only its own live session", async () => {
  const passkey = await createSoftwarePasskey("jive.sh");
  const browser = await registerAccount(client, passkey);
  const keychain = await client.query(api.keychain.list, { sessionToken: browser.sessionToken });
  expect(keychain).not.toHaveProperty("sshPublicKey");
  expect(keychain.passkeys).toHaveLength(1);

  // A program (jive login) opens a sign-in request; the person approves it with the passkey; the program claims it.
  const request = await client.action(api.signInRequests.open, {});
  expect(await client.action(api.signInRequests.claim, { requestId: request.requestId, claimSecret: request.claimSecret })).toEqual({ status: "pending" });
  const { options } = await client.action(api.auth.signInOptions, {});
  await client.action(api.auth.signIn, { challenge: options.challenge, response: await passkey.signIn(options), ...directApproval(request) });
  const claimedAt = Date.now();
  const claimed = await client.action(api.signInRequests.claim, { requestId: request.requestId, claimSecret: request.claimSecret });
  if (claimed.status !== "approved") throw new Error(`the approved request was not claimed: ${claimed.status}`);
  expect(claimed.expiresAt).toBeGreaterThanOrEqual(claimedAt + SESSION_MS - 5_000);
  expect(claimed.expiresAt).toBeLessThanOrEqual(Date.now() + SESSION_MS);
  const program = claimed.sessionToken;

  expect(await client.query(api.keychain.list, { sessionToken: program })).not.toHaveProperty("sshPublicKey");
  expect((await client.query(api.accounts.me, { sessionToken: program }))?.sessionExpiresAt).toBe(claimed.expiresAt);

  await Bun.sleep(1_500);
  const renewedAt = Date.now();
  const renewed = await client.mutation(api.sessions.renew, { sessionToken: program });
  expect(renewed?.username).toBe(browser.username);
  const extendedTo = (await client.query(api.accounts.me, { sessionToken: program }))!.sessionExpiresAt;
  expect(extendedTo).toBeGreaterThan(claimed.expiresAt);
  expect(extendedTo).toBeGreaterThanOrEqual(renewedAt + SESSION_MS);
  expect(extendedTo).toBeLessThanOrEqual(Date.now() + SESSION_MS);
  expect(renewed?.sessionExpiresAt).toBe(extendedTo);
  expect((await client.query(api.accounts.me, { sessionToken: browser.sessionToken }))!.sessionExpiresAt).toBe(browser.expiresAt);

  const accountId = JSON.parse(await convex(["run", "--inline-query",
    `return (await ctx.db.query("accounts").withIndex("by_username", (q) => q.eq("username", ${JSON.stringify(browser.username)})).unique())._id`])) as string;
  const ended = `jive_ended-${crypto.randomUUID()}`;
  const now = Date.now();
  const rows = resolve(SCRATCH_DIR, "ended-session.jsonl");
  writeFileSync(rows, `${JSON.stringify({ accountId, tokenHash: await sha256Hex(ended), origin: "signInRequest", createdAt: now - 2 * SESSION_MS, expiresAt: now - 1_000 })}\n`);
  await convex(["import", "--table", "sessions", "--append", "--yes", rows]);
  expect(await client.mutation(api.sessions.renew, { sessionToken: ended })).toBeNull();
  expect(await refusal(client.query(api.keychain.list, { sessionToken: ended }))).toContain("no live session");
  expect(await client.query(api.accounts.me, { sessionToken: ended })).toBeNull();
}, TIMEOUT);
