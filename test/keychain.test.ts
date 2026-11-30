import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { ConvexHttpClient } from "convex/browser";
import { ConvexError } from "convex/values";
import { api } from "../convex/_generated/api";
import { registerAccount } from "./support/accounts";
import { TEST_CONNECTION_KEY, TIMEOUT, generateGithubActionsJwks, initLocalDeployment, startDevServer, type DevServer } from "./support/localBackend";
import { createSoftwarePasskey, type SoftwarePasskey } from "./support/softwareAuthenticator";

/**
 * Changing an account's passkeys, inside Convex's runtime: every change takes a fresh assertion from a passkey the
 * account already has, over a challenge issued to that session for that change, and none is made with a session alone.
 */

let devServer: DevServer | undefined;
let client: ConvexHttpClient;

beforeAll(async () => {
  await initLocalDeployment({ GITHUB_ACTIONS_JWKS: (await generateGithubActionsJwks()).jwks, WEBSITE_DOMAIN: "jive.sh", CONNECTION_KEY: TEST_CONNECTION_KEY });
  devServer = await startDevServer();
  client = new ConvexHttpClient(devServer.url);
}, TIMEOUT);

afterAll(async () => {
  await devServer?.stop();
});

async function signIn(passkey: SoftwarePasskey) {
  const { options } = await client.action(api.auth.signInOptions, {});
  return await client.action(api.auth.signIn, { challenge: options.challenge, response: await passkey.signIn(options) });
}

async function refusal(call: Promise<unknown>): Promise<string> {
  const error = await call.then(() => undefined, (cause: unknown) => cause);
  expect(error).toBeInstanceOf(ConvexError);
  return String((error as ConvexError<string>).data);
}

async function newAccount() {
  const passkey = await createSoftwarePasskey("jive.sh");
  return { passkey, ...await registerAccount(client, passkey) };
}

const passkeyCount = async (sessionToken: string) => (await client.query(api.accounts.me, { sessionToken }))?.passkeys.length;
const PROMPT_EXPIRED = "This passkey prompt expired. Try again.";
const NOT_OURS = "Use a passkey this account already has.";

describe("adding a passkey on this device", () => {
  test("an existing passkey's assertion lets this session add one passkey, which then signs in", async () => {
    const account = await newAccount();
    const { options: asked } = await client.action(api.keychain.addPasskeyChallenge, { sessionToken: account.sessionToken });
    expect(asked.allowCredentials).toEqual([expect.objectContaining({ id: account.passkey.credentialId })]);
    expect(asked.userVerification).toBe("required");
    const { options } = await client.action(api.keychain.authorizeAddPasskey, { sessionToken: account.sessionToken, challenge: asked.challenge, response: await account.passkey.signIn(asked) });
    expect(options.user.name).toBe(account.username);
    expect(options.excludeCredentials).toEqual([expect.objectContaining({ id: account.passkey.credentialId })]);

    const added = await createSoftwarePasskey("jive.sh");
    const response = await added.register(options);
    await client.action(api.auth.addPasskey, { sessionToken: account.sessionToken, challenge: options.challenge, response });
    expect(await passkeyCount(account.sessionToken)).toBe(2);
    expect((await signIn(added)).username).toBe(account.username);
    // The permission was spent with it.
    const again = await (await createSoftwarePasskey("jive.sh")).register(options);
    expect(await refusal(client.action(api.auth.addPasskey, { sessionToken: account.sessionToken, challenge: options.challenge, response: again }))).toBe(PROMPT_EXPIRED);
    expect(await passkeyCount(account.sessionToken)).toBe(2);
  }, TIMEOUT);

  test("a session alone adds none, whether it was opened by a passkey or by an approved request", async () => {
    const account = await newAccount();
    const request = await client.action(api.signInRequests.open, {});
    const { options } = await client.action(api.auth.signInOptions, {});
    await client.action(api.auth.signIn, { challenge: options.challenge, response: await account.passkey.signIn(options), signInRequestId: request.requestId });
    const claimed = await client.action(api.signInRequests.claim, { requestId: request.requestId, claimSecret: request.claimSecret });
    if (claimed.status !== "approved") throw new Error("not approved");
    for (const sessionToken of [account.sessionToken, claimed.sessionToken]) {
      expect(await refusal(client.action(api.auth.addPasskeyOptions, { sessionToken }))).toContain("takes one this account already has");
      // Neither the assertion's own challenge nor a made-up one adds a passkey.
      const { options: asked } = await client.action(api.keychain.addPasskeyChallenge, { sessionToken });
      const foreign = await createSoftwarePasskey("jive.sh");
      const made = await foreign.register({ ...asked, user: { id: "x" } });
      expect(await refusal(client.action(api.auth.addPasskey, { sessionToken, challenge: asked.challenge, response: made }))).toBe(PROMPT_EXPIRED);
    }
    expect(await passkeyCount(account.sessionToken)).toBe(1);
  }, TIMEOUT);

  test("another account's passkey, a passkey nobody registered, and a signature over another challenge authorize nothing", async () => {
    const account = await newAccount();
    const stranger = await newAccount();
    const unregistered = await createSoftwarePasskey("jive.sh");
    for (const passkey of [stranger.passkey, unregistered]) {
      const { options } = await client.action(api.keychain.addPasskeyChallenge, { sessionToken: account.sessionToken });
      expect(await refusal(client.action(api.keychain.authorizeAddPasskey, { sessionToken: account.sessionToken, challenge: options.challenge, response: await passkey.signIn(options) }))).toBe(NOT_OURS);
    }
    const { options } = await client.action(api.keychain.addPasskeyChallenge, { sessionToken: account.sessionToken });
    const forSignIn = await account.passkey.signIn((await client.action(api.auth.signInOptions, {})).options);
    expect(await refusal(client.action(api.keychain.authorizeAddPasskey, { sessionToken: account.sessionToken, challenge: options.challenge, response: forSignIn }))).toContain("could not be verified");
    expect(await passkeyCount(account.sessionToken)).toBe(1);
  }, TIMEOUT);

  test("a challenge issued to one session is refused to every other, and a permission too", async () => {
    const account = await newAccount();
    const sameAccount = await signIn(account.passkey);
    const stranger = await newAccount();
    for (const other of [sameAccount.sessionToken, stranger.sessionToken]) {
      const { options } = await client.action(api.keychain.addPasskeyChallenge, { sessionToken: account.sessionToken });
      const response = await account.passkey.signIn(options);
      expect(await refusal(client.action(api.keychain.authorizeAddPasskey, { sessionToken: other, challenge: options.challenge, response }))).toBe(PROMPT_EXPIRED);

      const { options: asked } = await client.action(api.keychain.addPasskeyChallenge, { sessionToken: account.sessionToken });
      const { options: creation } = await client.action(api.keychain.authorizeAddPasskey, { sessionToken: account.sessionToken, challenge: asked.challenge, response: await account.passkey.signIn(asked) });
      const made = await (await createSoftwarePasskey("jive.sh")).register(creation);
      expect(await refusal(client.action(api.auth.addPasskey, { sessionToken: other, challenge: creation.challenge, response: made }))).toContain("Sign in again");
    }
    expect(await passkeyCount(account.sessionToken)).toBe(1);
    expect(await passkeyCount(stranger.sessionToken)).toBe(1);
  }, TIMEOUT);

  test("an assertion is used once and for the change it was asked for", async () => {
    const account = await newAccount();
    const sessionToken = account.sessionToken;
    const { options } = await client.action(api.keychain.addPasskeyChallenge, { sessionToken });
    const response = await account.passkey.signIn(options);
    await client.action(api.keychain.authorizeAddPasskey, { sessionToken, challenge: options.challenge, response });
    expect(await refusal(client.action(api.keychain.authorizeAddPasskey, { sessionToken, challenge: options.challenge, response }))).toBe(PROMPT_EXPIRED);

    // Asked for one change, it makes neither of the others, nor signs in; and a sign-in's makes no change.
    const { options: forAdding } = await client.action(api.keychain.addPasskeyChallenge, { sessionToken });
    expect(await refusal(client.action(api.keychain.openPhoneLink, { sessionToken, challenge: forAdding.challenge, response: await account.passkey.signIn(forAdding) }))).toBe(PROMPT_EXPIRED);
    const { options: forLinking } = await client.action(api.keychain.phoneLinkChallenge, { sessionToken });
    expect(await refusal(client.action(api.keychain.authorizeAddPasskey, { sessionToken, challenge: forLinking.challenge, response: await account.passkey.signIn(forLinking) }))).toBe(PROMPT_EXPIRED);
    const { options: forSigningIn } = await client.action(api.keychain.addPasskeyChallenge, { sessionToken });
    expect(await refusal(client.action(api.auth.signIn, { challenge: forSigningIn.challenge, response: await account.passkey.signIn(forSigningIn) }))).toBe(PROMPT_EXPIRED);
    const { options: fromSignIn } = await client.action(api.auth.signInOptions, {});
    expect(await refusal(client.action(api.keychain.authorizeAddPasskey, { sessionToken, challenge: fromSignIn.challenge, response: await account.passkey.signIn(fromSignIn) }))).toBe(PROMPT_EXPIRED);
    expect(await passkeyCount(sessionToken)).toBe(1);
  }, TIMEOUT);

  test("a signed-out or unknown session is refused before anything is read, and one signed out midway adds none", async () => {
    const account = await newAccount();
    const other = await signIn(account.passkey);
    const { options: asked } = await client.action(api.keychain.addPasskeyChallenge, { sessionToken: other.sessionToken });
    const { options: creation } = await client.action(api.keychain.authorizeAddPasskey, { sessionToken: other.sessionToken, challenge: asked.challenge, response: await account.passkey.signIn(asked) });
    await client.mutation(api.sessions.signOut, { sessionToken: other.sessionToken });
    const made = await (await createSoftwarePasskey("jive.sh")).register(creation);
    expect(await refusal(client.action(api.auth.addPasskey, { sessionToken: other.sessionToken, challenge: creation.challenge, response: made }))).toContain("Sign in again");
    for (const sessionToken of [other.sessionToken, "jive_unknown"]) {
      for (const call of [
        () => client.action(api.keychain.addPasskeyChallenge, { sessionToken }),
        () => client.action(api.keychain.phoneLinkChallenge, { sessionToken }),
        () => client.action(api.keychain.authorizeAddPasskey, { sessionToken, challenge: "x", response: null }),
        () => client.action(api.keychain.openPhoneLink, { sessionToken, challenge: "x", response: null }),
      ]) expect(await refusal(call())).toContain("Sign in again");
    }
    expect(await passkeyCount(account.sessionToken)).toBe(1);
  }, TIMEOUT);
});

describe("a phone link", () => {
  test("takes the account's own passkey; a stranger's, or another session's challenge, opens none", async () => {
    const account = await newAccount();
    const stranger = await newAccount();
    const { options } = await client.action(api.keychain.phoneLinkChallenge, { sessionToken: account.sessionToken });
    expect(options.allowCredentials).toEqual([expect.objectContaining({ id: account.passkey.credentialId })]);
    expect(await refusal(client.action(api.keychain.openPhoneLink, { sessionToken: account.sessionToken, challenge: options.challenge, response: await stranger.passkey.signIn(options) }))).toBe(NOT_OURS);
    const { options: own } = await client.action(api.keychain.phoneLinkChallenge, { sessionToken: account.sessionToken });
    const response = await account.passkey.signIn(own);
    expect(await refusal(client.action(api.keychain.openPhoneLink, { sessionToken: stranger.sessionToken, challenge: own.challenge, response }))).toBe(PROMPT_EXPIRED);
    // The attempt spent it, so the owner answers another.
    const { options: fresh } = await client.action(api.keychain.phoneLinkChallenge, { sessionToken: account.sessionToken });
    const opened = await client.action(api.keychain.openPhoneLink, { sessionToken: account.sessionToken, challenge: fresh.challenge, response: await account.passkey.signIn(fresh) });
    expect(Object.keys(opened).sort()).toEqual(["claimSecret", "expiresAt", "requestId"]);
    expect(await client.action(api.signInRequests.claim, { requestId: opened.requestId, claimSecret: "jive_claim_wrong" })).toEqual({ status: "gone" });
    const claimed = await client.action(api.signInRequests.claim, { requestId: opened.requestId, claimSecret: opened.claimSecret });
    if (claimed.status !== "approved") throw new Error("not approved");
    expect((await client.query(api.accounts.me, { sessionToken: claimed.sessionToken }))?.username).toBe(account.username);
    expect(await client.action(api.signInRequests.claim, { requestId: opened.requestId, claimSecret: opened.claimSecret })).toEqual({ status: "gone" });
  }, TIMEOUT);
});
