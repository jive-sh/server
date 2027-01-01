import { afterAll, beforeAll, expect, test } from "bun:test";
import { ConvexHttpClient } from "convex/browser";
import { ConvexError } from "convex/values";
import { api } from "../convex/_generated/api";
import { registerAccount } from "./support/accounts";
import { TEST_CONNECTION_KEY, TIMEOUT, convex, generateGithubActionsJwks, initLocalDeployment, startDevServer, stopDevServers } from "./support/localBackend";
import { challengeIn, createSoftwarePasskey } from "./support/softwareAuthenticator";
import { firstOf, present } from "./support/calls";

/** An account's username: what it is shown as, which its owner sets, apart from the name it was given at sign-up. */

let client: ConvexHttpClient;

beforeAll(async () => {
  await initLocalDeployment({ GITHUB_ACTIONS_JWKS: (await generateGithubActionsJwks()).jwks, WEBSITE_DOMAIN: "jive.sh", CONNECTION_KEY: TEST_CONNECTION_KEY });
  client = new ConvexHttpClient((await startDevServer()).url);
}, TIMEOUT);

afterAll(async () => {
  await stopDevServers();
});

const TAKEN = "That username is taken.";
const RULE = "A username is 3 to 32 letters, digits and hyphens, and starts and ends with a letter or digit.";
const fresh = () => `test-${crypto.randomUUID().slice(0, 13)}`;
async function newAccount() {
  const passkey = await createSoftwarePasskey("jive.sh");
  return { passkey, ...(await registerAccount(client, passkey)) };
}
const set = async (sessionToken: string, username: string) =>
  await client.mutation(api.accounts.setUsername, { sessionToken, username }).then(
    ({ username: now }) => now,
    (error: unknown) => (error instanceof ConvexError ? String(error.data) : String(error)),
  );
const shown = async (sessionToken: string) => (await present(client.query(api.accounts.me, { sessionToken }))).username;

test(
  "is what the account is shown as everywhere once set, and preserves its passkeys and sign-up name",
  async () => {
    const account = await newAccount();
    expect(await present(shown(account.sessionToken))).toBe(account.username);
    const before = await client.query(api.keychain.list, { sessionToken: account.sessionToken });
    const chosen = fresh();
    expect(await set(account.sessionToken, chosen)).toBe(chosen);
    expect(await present(shown(account.sessionToken))).toBe(chosen);
    const { options } = await client.action(api.auth.signInOptions, {});
    const signedIn = await client.action(api.auth.signIn, { challenge: challengeIn(options), response: await account.passkey.signIn(options) });
    expect(signedIn.username).toBe(chosen);
    expect<unknown>(await client.query(api.keychain.list, { sessionToken: account.sessionToken })).toEqual({
      ...before,
      passkeys: before.passkeys.map((passkey) => ({ ...passkey, lastUsedAt: expect.any(Number) })),
    });
    const { options: asked } = await client.action(api.keychain.addPasskeyChallenge, { sessionToken: account.sessionToken });
    const { options: creation } = await client.action(api.keychain.authorizeAddPasskey, {
      sessionToken: account.sessionToken,
      challenge: challengeIn(asked),
      response: await account.passkey.signIn(asked),
    });
    expect(creation).toMatchObject({ user: { name: chosen } });
    expect(await client.mutation(api.sessions.renew, { sessionToken: account.sessionToken })).toMatchObject({ username: chosen });
    // `accounts.username` keeps the original sign-up handle while `chosenUsername` holds the active display name.
    const row = await convex([
      "run",
      "--inline-query",
      `return (await ctx.db.query("accounts").withIndex("by_username", (q) => q.eq("username", "${account.username}")).unique()).chosenUsername`,
    ]);
    expect(JSON.parse(row)).toBe(chosen);
  },
  TIMEOUT,
);

test(
  "is unique across currently active usernames ignoring case, and switching releases old names immediately for reuse",
  async () => {
    const owner = await newAccount();
    const other = await newAccount();
    const first = fresh();
    const second = fresh();
    // Active sign-up username cannot be claimed by another account (case-insensitive).
    expect(await set(other.sessionToken, owner.username)).toBe(TAKEN);
    expect(await set(other.sessionToken, owner.username.toUpperCase())).toBe(TAKEN);
    expect(await present(shown(other.sessionToken))).toBe(other.username);

    // Active chosen username cannot be claimed by another account (case-insensitive).
    expect(await set(owner.sessionToken, first.toUpperCase())).toBe(first);
    expect(await set(other.sessionToken, first)).toBe(TAKEN);
    expect(await set(other.sessionToken, first.toUpperCase())).toBe(TAKEN);

    // Switching immediately releases the previous chosen username and original sign-up username.
    expect(await set(owner.sessionToken, second)).toBe(second);
    expect(JSON.parse(await convex(["run", "auth:usernameTaken", JSON.stringify({ username: first })]))).toBe(false);
    expect(JSON.parse(await convex(["run", "auth:usernameTaken", JSON.stringify({ username: first.toUpperCase() })]))).toBe(false);
    expect(JSON.parse(await convex(["run", "auth:usernameTaken", JSON.stringify({ username: owner.username })]))).toBe(false);

    // Another account can immediately claim the released chosen username, blocking the original owner while active.
    expect(await set(other.sessionToken, first)).toBe(first);
    expect(await present(shown(other.sessionToken))).toBe(first);
    expect(await set(owner.sessionToken, first)).toBe(TAKEN);
    expect(await set(owner.sessionToken, first.toUpperCase())).toBe(TAKEN);
    expect(await present(shown(owner.sessionToken))).toBe(second);

    // Another account can also claim the released sign-up username, releasing `first` immediately in turn.
    expect(await set(other.sessionToken, owner.username)).toBe(owner.username);
    expect(await present(shown(other.sessionToken))).toBe(owner.username);
    expect(JSON.parse(await convex(["run", "auth:usernameTaken", JSON.stringify({ username: first })]))).toBe(false);
    expect(await set(owner.sessionToken, owner.username)).toBe(TAKEN);

    // Only currently active usernames are reported as taken (case-insensitive).
    for (const username of [second, second.toUpperCase(), owner.username, owner.username.toUpperCase()])
      expect(JSON.parse(await convex(["run", "auth:usernameTaken", JSON.stringify({ username })]))).toBe(true);
    expect(JSON.parse(await convex(["run", "auth:usernameTaken", JSON.stringify({ username: fresh() })]))).toBe(false);
  },
  TIMEOUT,
);

test(
  "two accounts asking for one name at once: one gets it",
  async () => {
    const [one, two] = [await newAccount(), await newAccount()];
    const name = fresh();
    const answers: Array<string> = await Promise.all([set(one.sessionToken, name), set(two.sessionToken, name)]);
    expect(answers.sort()).toEqual([TAKEN, name].sort());
  },
  TIMEOUT,
);

test(
  "is 3 to 32 letters, digits and inner hyphens, and takes a live session",
  async () => {
    const account = await newAccount();
    for (const username of ["", "ab", "-abc", "abc-", "a".repeat(33), "a b", "a_b", "a.b", "аlex", "abc\n"])
      expect(await set(account.sessionToken, username)).toBe(RULE);
    expect(await present(shown(account.sessionToken))).toBe(account.username);
    expect(await set("jive_unknown", fresh())).toContain("no live session");
    await client.mutation(api.sessions.signOut, { sessionToken: account.sessionToken });
    expect(await set(account.sessionToken, fresh())).toContain("no live session");
  },
  TIMEOUT,
);

test(
  "an account can switch more than ten times without permanent reservation",
  async () => {
    const account = await newAccount();
    const other = await newAccount();
    const names = Array.from({ length: 12 }, fresh);
    for (const name of names) expect(await set(account.sessionToken, name)).toBe(name);
    const oldest = firstOf(names);
    expect(JSON.parse(await convex(["run", "auth:usernameTaken", JSON.stringify({ username: oldest })]))).toBe(false);
    expect(await set(other.sessionToken, oldest)).toBe(oldest);
    expect(await present(shown(other.sessionToken))).toBe(oldest);
  },
  TIMEOUT,
);
