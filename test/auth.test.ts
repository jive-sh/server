import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { ConvexHttpClient } from "convex/browser";
import { api } from "../convex/_generated/api";
import { TIMEOUT, convex, generateGithubActionsJwks, initLocalDeployment, startDevServer, stopDevServers } from "./support/localBackend";
import { directApproval, type DirectApproval, registerAccount } from "./support/accounts";
import { challengeIn, createSoftwarePasskey, type SoftwarePasskey } from "./support/softwareAuthenticator";
import { maybe, present, printedFields, refusal } from "./support/calls";
import { Option } from "effect";

/**
 * Passkey sign-in, sessions and program sign-in requests end to end, inside Convex's runtime: the functions pushed
 * to an anonymous local backend with `WEBSITE_DOMAIN=jive.sh`, called through `ConvexHttpClient` (what a CLI or
 * daemon uses), with a software passkey producing real WebAuthn responses so `@simplewebauthn/server` verifies them
 * for real.
 */

let client: ConvexHttpClient;

beforeAll(async () => {
  await initLocalDeployment({ GITHUB_ACTIONS_JWKS: (await generateGithubActionsJwks()).jwks, WEBSITE_DOMAIN: "jive.sh" });
  client = new ConvexHttpClient((await startDevServer()).url);
}, TIMEOUT);

afterAll(async () => {
  await stopDevServers();
});

const register = (passkey: SoftwarePasskey) => registerAccount(client, passkey);

async function signIn(passkey: SoftwarePasskey, approval: DirectApproval | Record<string, never> = {}) {
  const { options } = await client.action(api.auth.signInOptions, {});
  return await client.action(api.auth.signIn, { challenge: challengeIn(options), response: await passkey.signIn(options), ...approval });
}

describe("registration and sign-in", () => {
  test(
    "registering creates an account with its passkey and a working session",
    async () => {
      const passkey = await createSoftwarePasskey("jive.sh");
      const opened = await register(passkey);
      expect(opened.sessionToken).toStartWith("jive_");
      expect(opened.username).toMatch(/^[a-z]+-[a-z]+-[a-z]+$/);
      const me = await present(client.query(api.accounts.me, { sessionToken: opened.sessionToken }));
      expect(me).toMatchObject({ username: opened.username, passkeys: [{ credentialId: passkey.credentialId }] });
    },
    TIMEOUT,
  );

  test(
    "signing in with a registered passkey opens a new session for the same account",
    async () => {
      const passkey = await createSoftwarePasskey("jive.sh");
      const registered = await register(passkey);
      const signedIn = await signIn(passkey);
      expect(signedIn.sessionToken).not.toBe(registered.sessionToken);
      expect(signedIn.username).toBe(registered.username);
      expect(await present(client.query(api.accounts.me, { sessionToken: signedIn.sessionToken }))).toMatchObject({ username: registered.username });
    },
    TIMEOUT,
  );

  test(
    "an unregistered passkey, another origin, or a reused challenge is refused",
    async () => {
      const stranger = await createSoftwarePasskey("jive.sh");
      expect(await refusal(signIn(stranger))).toContain("not registered");

      const passkey = await createSoftwarePasskey("jive.sh");
      await register(passkey);
      expect(await refusal(signIn(passkey.from("https://evil.example")))).toContain("could not be verified");

      const { options } = await client.action(api.auth.signInOptions, {});
      const response = await passkey.signIn(options);
      await client.action(api.auth.signIn, { challenge: challengeIn(options), response });
      expect(await refusal(client.action(api.auth.signIn, { challenge: challengeIn(options), response }))).toContain("expired");
    },
    TIMEOUT,
  );

  test(
    "a made-up session token opens nothing, and signing out revokes a session at once",
    async () => {
      expect(await maybe(client.query(api.accounts.me, { sessionToken: "jive_not-a-token" }))).toEqual(Option.none());
      const opened = await register(await createSoftwarePasskey("jive.sh"));
      await client.mutation(api.sessions.signOut, { sessionToken: opened.sessionToken });
      expect(await maybe(client.query(api.accounts.me, { sessionToken: opened.sessionToken }))).toEqual(Option.none());
    },
    TIMEOUT,
  );

  test(
    "a passkey imported from skill-sync signs in to the account made for it",
    async () => {
      const passkey = await createSoftwarePasskey("jive.sh");
      const imported = printedFields(
        await convex([
          "run",
          "seed:accountWithPasskey",
          JSON.stringify({
            webAuthnUserId: crypto.randomUUID(),
            credentialId: passkey.credentialId,
            publicKey: passkey.publicKey,
            passkeyCreatedAt: 1792648583208,
          }),
        ]),
      );
      expect(imported["created"]).toBe(true);
      const { username } = await signIn(passkey);
      expect(imported["username"]).toBe(username);
      const again = JSON.parse(
        await convex([
          "run",
          "seed:accountWithPasskey",
          JSON.stringify({
            webAuthnUserId: crypto.randomUUID(),
            credentialId: passkey.credentialId,
            publicKey: passkey.publicKey,
            passkeyCreatedAt: 1792648583208,
          }),
        ]),
      );
      expect(again).toEqual({ username, created: false });
    },
    TIMEOUT,
  );
});

describe("a program signing in through a sign-in request", () => {
  test(
    "the person approves with a passkey and the program claims a session of its own, once",
    async () => {
      const passkey = await createSoftwarePasskey("jive.sh");
      const registered = await register(passkey);

      const request = await client.action(api.signInRequests.open, {});
      expect(request.loginUrl).toStartWith(`https://jive.sh/login?request=${request.requestId}&approval=`);
      expect(request.claimSecret).toStartWith("jive_claim_");
      expect<unknown>(await present(client.query(api.signInRequests.describe, { requestId: request.requestId }))).toEqual({
        status: "pending",
        callers: [],
        requestedAt: expect.any(Number),
      });
      expect(Object.keys(request).sort()).toEqual(["approvalDevices", "claimSecret", "expiresAt", "loginUrl", "requestId"]);
      expect(request.approvalDevices).toBe(0);
      expect(await client.action(api.signInRequests.claim, { requestId: request.requestId, claimSecret: request.claimSecret })).toEqual({ status: "pending" });

      const browser = await signIn(passkey, { ...directApproval(request) });
      expect(await client.action(api.signInRequests.claim, { requestId: request.requestId, claimSecret: "jive_claim_wrong" })).toEqual({ status: "gone" });
      const claimed = await client.action(api.signInRequests.claim, { requestId: request.requestId, claimSecret: request.claimSecret });
      if (claimed.status !== "approved") throw new Error(`expected approved, got ${claimed.status}`);
      expect(claimed.sessionToken).not.toBe(browser.sessionToken);
      expect(await present(client.query(api.accounts.me, { sessionToken: claimed.sessionToken }))).toMatchObject({ username: registered.username });

      expect(await client.action(api.signInRequests.claim, { requestId: request.requestId, claimSecret: request.claimSecret })).toEqual({ status: "gone" });
      expect(await maybe(client.query(api.signInRequests.describe, { requestId: request.requestId }))).toEqual(Option.none());
    },
    TIMEOUT,
  );

  test(
    "a request already approved cannot be approved again, and the second ceremony opens no session",
    async () => {
      const passkey = await createSoftwarePasskey("jive.sh");
      await register(passkey);
      const request = await client.action(api.signInRequests.open, {});
      await signIn(passkey, { ...directApproval(request) });
      expect(await refusal(signIn(passkey, { ...directApproval(request) }))).toContain("expired or was already used");
      expect(await maybe(client.query(api.signInRequests.describe, { requestId: "not-an-id" }))).toEqual(Option.none());
    },
    TIMEOUT,
  );

  test(
    "registering from the login page approves the request too",
    async () => {
      const request = await client.action(api.signInRequests.open, {});
      const registered = await registerAccount(client, await createSoftwarePasskey("jive.sh"), directApproval(request));
      const claimed = await client.action(api.signInRequests.claim, { requestId: request.requestId, claimSecret: request.claimSecret });
      if (claimed.status !== "approved") throw new Error(`expected approved, got ${claimed.status}`);
      expect(await present(client.query(api.accounts.me, { sessionToken: claimed.sessionToken }))).toMatchObject({ username: registered.username });
    },
    TIMEOUT,
  );
});
