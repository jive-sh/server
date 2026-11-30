import { afterAll, beforeAll, expect, test } from "bun:test";
import { ConvexHttpClient } from "convex/browser";
import { api } from "../convex/_generated/api";
import { registerAccount } from "./support/accounts";
import { TEST_CONNECTION_KEY, TIMEOUT, generateGithubActionsJwks, initLocalDeployment, startDevServer, type DevServer } from "./support/localBackend";
import { createSoftwarePasskey } from "./support/softwareAuthenticator";

/** A phone link ends with the session that opened it. */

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

test("a link whose opening session was signed out opens nothing; one whose session lives opens the phone's", async () => {
  const passkey = await createSoftwarePasskey("jive.sh");
  const account = await registerAccount(client, passkey);
  const open = async () => {
    const { options } = await client.action(api.keychain.phoneLinkChallenge, { sessionToken: account.sessionToken });
    return await client.action(api.keychain.openPhoneLink, { sessionToken: account.sessionToken, challenge: options.challenge, response: await passkey.signIn(options) });
  };
  const used = await open();
  expect((await client.action(api.signInRequests.claim, { requestId: used.requestId, claimSecret: used.claimSecret })).status).toBe("approved");
  const left = await open();
  await client.mutation(api.sessions.signOut, { sessionToken: account.sessionToken });
  expect(await client.action(api.signInRequests.claim, { requestId: left.requestId, claimSecret: left.claimSecret })).toEqual({ status: "gone" });
}, TIMEOUT);
