import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { ConvexHttpClient } from "convex/browser";
import { api } from "../convex/_generated/api";
import { toBase64Url } from "../convex/model/tokens";
import { androidOriginOfFingerprint } from "../convex/model/androidApps";
import { enableSessionAdmin, registerAccount } from "./support/accounts";
import {
  TEST_CONNECTION_KEY,
  TIMEOUT,
  generateGithubActionsJwks,
  initLocalDeployment,
  localSiteUrl,
  startDevServer,
  stopDevServers,
} from "./support/localBackend";
import { challengeIn, createSoftwarePasskey, type SoftwarePasskey } from "./support/softwareAuthenticator";
import { fieldsOf, firstOf, present, refusal } from "./support/calls";
import { Schema } from "effect";

/**
 * Phone approval end to end, inside Convex's runtime: a person registers on the website, the Jive app on their
 * Android phone signs in with the same (synced) passkey and turns on phone approval, a program opens a sign-in
 * request naming the account by its last session token, the push reaches a fake Expo push service, and the phone's
 * passkey ceremony, with the app's `android:apk-key-hash:` origin, approves it so the program claims its session.
 * A fake website serves `/.well-known/assetlinks.json`, which is what admits the app's origin.
 */

/** A made-up signing certificate's SHA-256, as EAS and assetlinks.json write it. */
const APP_FINGERPRINT = Array.from({ length: 32 }, (_, index) => index.toString(16).padStart(2, "0").toUpperCase()).join(":");
const APP_ORIGIN = androidOriginOfFingerprint(APP_FINGERPRINT);
const OTHER_APP_ORIGIN = androidOriginOfFingerprint(Array.from({ length: 32 }, () => "AB").join(":"));

const PushMessage = Schema.Struct({
  to: Schema.String,
  title: Schema.String,
  body: Schema.String,
  data: Schema.Struct({ kind: Schema.String, requestId: Schema.String }),
  priority: Schema.String,
  ttl: Schema.Number,
  channelId: Schema.String,
});
type PushMessage = typeof PushMessage.Type;
const decodeMessages = Schema.decodeUnknownSync(Schema.Array(PushMessage));

let fakes: ReturnType<typeof Bun.serve>;
const pushed: Array<PushMessage> = [];
/** Tokens the fake push service answers `DeviceNotRegistered` for, as Expo does after an uninstall. */
const uninstalled = new Set<string>();
let client: ConvexHttpClient;

beforeAll(async () => {
  fakes = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === "/.well-known/assetlinks.json") {
        return Response.json([
          {
            relation: ["delegate_permission/common.handle_all_urls", "delegate_permission/common.get_login_creds"],
            target: { namespace: "android_app", package_name: "sh.jive.app", sha256_cert_fingerprints: [APP_FINGERPRINT] },
          },
          // Only App Links, no passkeys: this app's origin must stay refused.
          {
            relation: ["delegate_permission/common.handle_all_urls"],
            target: { namespace: "android_app", package_name: "sh.jive.other", sha256_cert_fingerprints: [Array.from({ length: 32 }, () => "AB").join(":")] },
          },
        ]);
      }
      if (url.pathname === "/--/api/v2/push/send" && request.method === "POST") {
        const messages = decodeMessages(await request.json());
        pushed.push(...messages);
        return Response.json({
          data: messages.map((message) =>
            uninstalled.has(message.to)
              ? { status: "error", message: "not registered", details: { error: "DeviceNotRegistered" } }
              : { status: "ok", id: crypto.randomUUID() },
          ),
        });
      }
      return new Response("not found", { status: 404 });
    },
  });
  const fakeOrigin = fakes.url.origin;
  await initLocalDeployment({
    GITHUB_ACTIONS_JWKS: (await generateGithubActionsJwks()).jwks,
    WEBSITE_DOMAIN: "jive.sh",
    CONNECTION_KEY: TEST_CONNECTION_KEY,
    ASSET_LINKS_URL: `${fakeOrigin}/.well-known/assetlinks.json`,
    EXPO_PUSH_URL: `${fakeOrigin}/--/api/v2/push/send`,
  });
  client = new ConvexHttpClient((await startDevServer()).url);
}, TIMEOUT);

afterAll(async () => {
  await stopDevServers();
  fakes.stop(true);
});

async function signIn(passkey: SoftwarePasskey, asked: { readonly signInRequestId: string } | Record<string, never> = {}) {
  const { options } = await client.action(api.auth.signInOptions, {});
  const response = await passkey.signIn(options);
  return await client.action(api.auth.signIn, {
    challenge: challengeIn(options),
    response,
    ...asked,
  });
}

const expoPushToken = () => `ExponentPushToken[${crypto.randomUUID().replaceAll("-", "")}]`;

async function turnOn(passkey: SoftwarePasskey, sessionToken: string, expoPushToken: string, osName: string) {
  const response = await fetch(localSiteUrl() + "/device-check-in", {
    method: "POST",
    body: JSON.stringify({ sessionToken, kind: "phone", osName, deviceSecret: toBase64Url(crypto.getRandomValues(new Uint8Array(32))) }),
  });
  expect(response.status).toBe(200);
  await enableSessionAdmin(client, passkey.from(APP_ORIGIN), { sessionToken, expoPushToken });
}

/** Waits for the scheduled push of `requestId` to reach the fake push service. */
async function pushesOf(requestId: string, count: number): Promise<ReadonlyArray<PushMessage>> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const matching = pushed.filter((message) => message.data.requestId === requestId);
    if (matching.length >= count) return matching;
    await Bun.sleep(100);
  }
  throw new Error(`push of ${requestId} never arrived; pushed: ${JSON.stringify(pushed)}`);
}

describe("a passkey from the Jive Android app", () => {
  test(
    "signs in with the app's origin, which jive.sh's asset links grant passkeys to",
    async () => {
      const passkey = await createSoftwarePasskey("jive.sh");
      const registered = await registerAccount(client, passkey);
      const onPhone = await signIn(passkey.from(APP_ORIGIN));
      expect(onPhone.username).toBe(registered.username);
    },
    TIMEOUT,
  );

  test(
    "an app the asset links grant only App Links, not passkeys, is refused",
    async () => {
      const passkey = await createSoftwarePasskey("jive.sh");
      await registerAccount(client, passkey);
      expect(await refusal(signIn(passkey.from(OTHER_APP_ORIGIN)))).toContain("could not be verified");
    },
    TIMEOUT,
  );
});

describe("phone approval of a program's sign-in", () => {
  test(
    "a request opened with the account's last session token is pushed to its phone, and the phone's passkey approves it",
    async () => {
      pushed.length = 0;
      const passkey = await createSoftwarePasskey("jive.sh");
      const desktop = await registerAccount(client, passkey);
      const phone = await signIn(passkey.from(APP_ORIGIN));
      const token = expoPushToken();
      await turnOn(passkey, phone.sessionToken, token, "Pixel 9");
      expect(await present(client.query(api.approvalDevices.list, { sessionToken: desktop.sessionToken }))).toMatchObject([
        { label: "Pixel 9", createdAt: expect.any(Number) },
      ]);

      // The CLI's previous session, here the desktop's: what `jive login` keeps on disk after it expires.
      const request = await client.action(api.signInRequests.open, { previousSessionToken: desktop.sessionToken });
      expect(request.approvalDevices).toBe(1);
      const listed = await pushesOf(request.requestId, 1);
      const push = firstOf(listed);
      expect(push).toMatchObject({
        to: token,
        data: { kind: "signInRequest", requestId: request.requestId },
        priority: "high",
        channelId: "sign-in-requests",
      });
      expect(push.body).not.toContain(desktop.username);
      expect(push.ttl).toBeGreaterThan(500);
      expect(await client.action(api.signInRequests.claim, { requestId: request.requestId, claimSecret: request.claimSecret })).toEqual({ status: "pending" });

      // Tapping the notification: the app's passkey ceremony, carrying the request.
      const approve = { sessionToken: phone.sessionToken, requestId: push.data.requestId };
      const { options } = await client.action(api.signInRequests.approveOptions, approve);
      await client.action(api.signInRequests.approve, {
        ...approve,
        challenge: challengeIn(options),
        response: await passkey.from(APP_ORIGIN).signIn(options),
      });
      const claimed = await client.action(api.signInRequests.claim, { requestId: request.requestId, claimSecret: request.claimSecret });
      expect(claimed.status).toBe("approved");
      if (claimed.status !== "approved") throw new Error("unreachable");
      expect(await present(client.query(api.accounts.me, { sessionToken: claimed.sessionToken }))).toMatchObject({ username: desktop.username });
    },
    TIMEOUT,
  );

  test(
    "no previous session, an unknown one, or a signed-out one pushes to nobody",
    async () => {
      pushed.length = 0;
      const passkey = await createSoftwarePasskey("jive.sh");
      const desktop = await registerAccount(client, passkey);
      await turnOn(passkey, desktop.sessionToken, expoPushToken(), "Phone");

      expect((await client.action(api.signInRequests.open, {})).approvalDevices).toBe(0);
      expect((await client.action(api.signInRequests.open, { previousSessionToken: "jive_unknown" })).approvalDevices).toBe(0);
      const signedOut = await signIn(passkey);
      await client.mutation(api.sessions.signOut, { sessionToken: signedOut.sessionToken });
      expect((await client.action(api.signInRequests.open, { previousSessionToken: signedOut.sessionToken })).approvalDevices).toBe(0);

      await Bun.sleep(1500);
      expect(pushed).toEqual([]);
    },
    TIMEOUT,
  );

  test(
    "a phone Expo reports as no longer registered is forgotten",
    async () => {
      pushed.length = 0;
      const passkey = await createSoftwarePasskey("jive.sh");
      const desktop = await registerAccount(client, passkey);
      const kept = expoPushToken();
      const gone = expoPushToken();
      uninstalled.add(gone);
      await turnOn(passkey, desktop.sessionToken, kept, "Kept");
      await turnOn(passkey, (await signIn(passkey)).sessionToken, gone, "Uninstalled");

      const request = await client.action(api.signInRequests.open, { previousSessionToken: desktop.sessionToken });
      expect(request.approvalDevices).toBe(2);
      await pushesOf(request.requestId, 2);
      for (let attempt = 0; attempt < 50; attempt += 1) {
        const devices = await present(client.query(api.approvalDevices.list, { sessionToken: desktop.sessionToken }));
        if (devices.length === 1) break;
        await Bun.sleep(100);
      }
      expect(await present(client.query(api.approvalDevices.list, { sessionToken: desktop.sessionToken }))).toMatchObject([{ label: "Kept" }]);
    },
    TIMEOUT,
  );

  test(
    "retired approval mutations ask the client to update",
    async () => {
      const owner = await registerAccount(client, await createSoftwarePasskey("jive.sh"));
      const token = expoPushToken();
      expect(await refusal(client.mutation(api.approvalDevices.enable, { sessionToken: owner.sessionToken, expoPushToken: token, label: "Phone" }))).toContain(
        "Update Jive",
      );
      expect(await refusal(client.mutation(api.approvalDevices.disable, { sessionToken: owner.sessionToken, expoPushToken: token }))).toContain("Update Jive");
      expect(await present(client.query(api.approvalDevices.list, { sessionToken: owner.sessionToken }))).toEqual([]);
    },
    TIMEOUT,
  );
});

const decodeUser = Schema.decodeUnknownSync(Schema.Struct({ user: Schema.Struct({ id: Schema.String }) }));

describe("adding a phone whose platform does not sync the account's passkey", () => {
  async function addPasskey(sessionToken: string, passkey: SoftwarePasskey, origin: string) {
    const { options } = await client.action(api.auth.addPasskeyOptions, { sessionToken });
    const response = await passkey.from(origin).register(options);
    await client.action(api.auth.addPasskey, { sessionToken, challenge: challengeIn(options), response });
  }

  /** The website's "Add a phone": the computer's passkey opens a link, and the phone that scans it claims a session. */
  async function linkPhone(desktop: { readonly sessionToken: string }, desktopPasskey: SoftwarePasskey) {
    const { options } = await client.action(api.keychain.phoneLinkChallenge, { sessionToken: desktop.sessionToken });
    const response = await desktopPasskey.signIn(options);
    const link = await client.action(api.keychain.openPhoneLink, { sessionToken: desktop.sessionToken, challenge: challengeIn(options), response });
    const claimed = await client.action(api.signInRequests.claim, { requestId: link.requestId, claimSecret: link.claimSecret });
    if (claimed.status !== "approved") throw new Error(`claim answered ${claimed.status}`);
    return claimed.sessionToken;
  }

  test(
    "the desktop's passkey opens a link whose claim the phone redeems, and the phone adds one passkey it then signs in with",
    async () => {
      const desktopPasskey = await createSoftwarePasskey("jive.sh");
      const desktop = await registerAccount(client, desktopPasskey);
      const phoneToken = await linkPhone(desktop, desktopPasskey);

      const phonePasskey = await createSoftwarePasskey("jive.sh");
      // Cancelling the phone's prompt asks for options again; only one passkey comes of them.
      const spare = await client.action(api.auth.addPasskeyOptions, { sessionToken: phoneToken });
      await addPasskey(phoneToken, phonePasskey, APP_ORIGIN);
      const second = await (await createSoftwarePasskey("jive.sh")).from(APP_ORIGIN).register(spare.options);
      expect(
        await refusal(client.action(api.auth.addPasskey, { sessionToken: phoneToken, challenge: challengeIn(spare.options), response: second })),
      ).toContain("takes one this account already has");
      expect(await refusal(client.action(api.auth.addPasskeyOptions, { sessionToken: phoneToken }))).toContain("takes one this account already has");

      const me = await present(client.query(api.accounts.me, { sessionToken: desktop.sessionToken }));
      expect(me.passkeys).toHaveLength(2);
      expect((await signIn(phonePasskey.from(APP_ORIGIN))).username).toBe(desktop.username);
    },
    TIMEOUT,
  );

  test(
    "options issued to one session cannot be spent by another session, of the same account or another, and an ended session gets none",
    async () => {
      const ownerPasskey = await createSoftwarePasskey("jive.sh");
      const owner = await registerAccount(client, ownerPasskey);
      const otherSession = await signIn(ownerPasskey);
      const stranger = await registerAccount(client, await createSoftwarePasskey("jive.sh"));
      const phoneToken = await linkPhone(owner, ownerPasskey);
      for (const thief of [stranger, otherSession]) {
        const { options } = await client.action(api.auth.addPasskeyOptions, { sessionToken: phoneToken });
        const response = await (await createSoftwarePasskey("jive.sh")).from(APP_ORIGIN).register(options);
        expect(await refusal(client.action(api.auth.addPasskey, { sessionToken: thief.sessionToken, challenge: challengeIn(options), response }))).toContain(
          "Sign in again",
        );
      }
      expect((await present(client.query(api.accounts.me, { sessionToken: owner.sessionToken }))).passkeys).toHaveLength(1);
      expect(await refusal(client.action(api.auth.addPasskeyOptions, { sessionToken: "jive_unknown" }))).toContain("Sign in again");
    },
    TIMEOUT,
  );

  test(
    "the new passkey carries the account's own user handle and excludes its existing passkeys",
    async () => {
      const passkey = await createSoftwarePasskey("jive.sh");
      const opened = await registerAccount(client, passkey);
      const { options: registration } = await client.action(api.auth.registrationOptions, {});
      const { options } = await client.action(api.auth.addPasskeyOptions, { sessionToken: await linkPhone(opened, passkey) });
      expect(options).toMatchObject({ user: { name: opened.username }, excludeCredentials: [{ id: passkey.credentialId }] });
      expect(fieldsOf(options)["user"]).not.toHaveProperty("id", decodeUser(registration).user.id);
    },
    TIMEOUT,
  );
});
