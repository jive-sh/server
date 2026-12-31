import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { Effect, Option, Result, Schema } from "effect";
import { api } from "../convex/_generated/api";
import { sha256Hex } from "../convex/model/tokens";
import { relyingPartyAt, websiteOf } from "../convex/model/websiteDomain";
import schema from "../convex/schema";
import { refusal, rememberVariables, setVariable } from "./support/calls";
import { challengeIn, createSoftwarePasskey, type SoftwarePasskey } from "./support/softwareAuthenticator";

/**
 * A pull request's server, whose website is every preview of the app (`WEBSITE_DOMAIN` with a `*`), and production's, which
 * must refuse all of them. The passkeys are software ones whose real responses the server's own verification checks.
 */

const PREVIEWS = "jive-sh--*.expo.app";
const FIRST = "jive-sh--pr-52-2fe0ecd0.expo.app";
const SECOND = "jive-sh--pr-52-a1b2c3d4.expo.app";

const restore = rememberVariables(["WEBSITE_DOMAIN", "ASSET_LINKS_URL"]);
beforeEach(() => {
  setVariable("WEBSITE_DOMAIN", Option.some(PREVIEWS));
  setVariable("ASSET_LINKS_URL", Option.none());
});
afterEach(restore);

const setUp = () =>
  convexTest(schema, {
    "../convex/_generated/api.js": () => import("../convex/_generated/api.js"),
    "../convex/auth.ts": () => import("../convex/auth"),
    "../convex/http.ts": () => import("../convex/http"),
    "../convex/keychain.ts": () => import("../convex/keychain"),
    "../convex/signInRequests.ts": () => import("../convex/signInRequests"),
  });
type Server = ReturnType<typeof setUp>;

/** Origins that are no preview's, though each looks like one. */
const LOOKALIKES = [
  { name: "a domain it only starts like", origin: "https://jive-sh--x.expo.app.evil.example" },
  { name: "a hostname it only ends like", origin: "https://evil-jive-sh--x.expo.app" },
  { name: "a trailing dot", origin: "https://jive-sh--x.expo.app." },
  { name: "a dot where the * is", origin: "https://jive-sh--x.evil.expo.app" },
  { name: "a label before it", origin: "https://evil.jive-sh--x.expo.app" },
  { name: "a port", origin: "https://jive-sh--x.expo.app:8443" },
  { name: "the default port written out", origin: "https://jive-sh--x.expo.app:443" },
  { name: "another scheme", origin: "http://jive-sh--x.expo.app" },
  { name: "no scheme", origin: "jive-sh--x.expo.app" },
  { name: "a path", origin: "https://jive-sh--x.expo.app/" },
  { name: "a user", origin: "https://jive-sh--x@evil.example/.expo.app" },
  { name: "nothing where the * is", origin: "https://jive-sh--.expo.app" },
  { name: "a hyphen first where the * is", origin: "https://jive-sh---x.expo.app" },
  { name: "a hyphen last where the * is", origin: "https://jive-sh--x-.expo.app" },
  { name: "capitals", origin: "https://jive-sh--X.expo.app" },
  { name: "a letter outside ASCII", origin: "https://jive-sh--é.expo.app" },
  { name: "a line break after it", origin: "https://jive-sh--x.expo.app\n" },
  { name: "a line break where the * is", origin: "https://jive-sh--x\n.expo.app" },
  { name: "the * itself", origin: "https://jive-sh--*.expo.app" },
  { name: "a label longer than a hostname's", origin: `https://jive-sh--${"x".repeat(55)}.expo.app` },
  { name: "the app's production address at Expo", origin: "https://jive-sh.expo.app" },
  { name: "another project's", origin: "https://jive-shop--x.expo.app" },
  { name: "another host", origin: "https://jive-sh--x.expo.dev" },
  { name: "production", origin: "https://jive.sh" },
];

describe("which pages are the website", () => {
  const siteOf = (domain: string) => Effect.runSync(websiteOf(Option.some(domain)));

  test("each preview is a relying party of its own, named by its hostname", () => {
    const longest = `jive-sh--${"x".repeat(54)}.expo.app`;
    for (const hostname of [FIRST, SECOND, "jive-sh--x.expo.app", "jive-sh--staging.expo.app", "jive-sh--a--b.expo.app", longest]) {
      expect(relyingPartyAt(siteOf(PREVIEWS), `https://${hostname}`)).toEqual(Option.some({ id: hostname, origin: `https://${hostname}` }));
    }
  });

  test.each(LOOKALIKES)("no preview is $name", ({ origin }) => {
    expect(relyingPartyAt(siteOf(PREVIEWS), origin)).toEqual(Option.none());
  });

  test.each([
    { domain: "*" },
    { domain: "*.expo.app" },
    { domain: "--*.expo.app" },
    { domain: "jive-sh*.expo.app" },
    { domain: "jive-sh-*.expo.app" },
    { domain: "jive-sh--*" },
    { domain: "jive-sh--*.app" },
    { domain: "jive-sh--*-x.expo.app" },
    { domain: "jive-sh--*.*.app" },
    { domain: "jive-sh--**.expo.app" },
    { domain: "evil.jive-sh--*.expo.app" },
    { domain: "jive-sh--*.expo.app:8443" },
    { domain: "https://jive-sh--*.expo.app" },
  ])("$domain names no website, since its * could take in somebody else's", ({ domain }) => {
    expect(Result.isFailure(Effect.runSync(Effect.result(websiteOf(Option.some(domain)))))).toBe(true);
  });

  test("without a * the website is one address, and nothing else is it", () => {
    const production = siteOf("jive.sh");
    expect(relyingPartyAt(production, "https://jive.sh")).toEqual(Option.some({ id: "jive.sh", origin: "https://jive.sh" }));
    for (const origin of [`https://${FIRST}`, "https://www.jive.sh", "https://jive.sh.", "http://jive.sh"]) {
      expect(relyingPartyAt(production, origin)).toEqual(Option.none());
    }
  });
});

const signUp = async (t: Server, passkey: SoftwarePasskey) => {
  const { options } = await t.action(api.auth.registrationOptions, {});
  return await t.action(api.auth.register, { challenge: challengeIn(options), response: await passkey.register(options) });
};
const signIn = async (t: Server, passkey: SoftwarePasskey) => {
  const { options } = await t.action(api.auth.signInOptions, {});
  return await t.action(api.auth.signIn, { challenge: challengeIn(options), response: await passkey.signIn(options) });
};
const opened = (t: Server) =>
  t.run(async ({ db }) => ({
    accounts: (await db.query("accounts").withIndex("by_creation_time").take(256)).length,
    passkeys: (await db.query("passkeys").withIndex("by_creation_time").take(256)).length,
    sessions: (await db.query("sessions").withIndex("by_creation_time").take(256)).length,
  }));
const NOTHING = { accounts: 0, passkeys: 0, sessions: 0 };

/** Stores a passkey as an account's, made for the hostname given. */
const store = (t: Server, input: { readonly passkey: SoftwarePasskey; readonly madeFor: object }) =>
  t.run(async ({ db }) => {
    const accountId = await db.insert("accounts", { username: "owner", webAuthnUserId: "owner", createdAt: 1 });
    const { credentialId, publicKey } = input.passkey;
    return { accountId, passkeyId: await db.insert("passkeys", { accountId, credentialId, publicKey, createdAt: 1, ...input.madeFor }) };
  });

const Registration = Schema.Struct({ rp: Schema.Record(Schema.String, Schema.Unknown) });
const relyingPartyIn = (options: unknown) => Schema.decodeUnknownSync(Registration)(options).rp;

describe("on a pull request's server", () => {
  test("a person creates an account on a preview and signs in there, and the passkey is kept as that preview's", async () => {
    const t = setUp();
    const passkey = await createSoftwarePasskey(FIRST);
    expect(await signUp(t, passkey)).toHaveProperty("sessionToken");
    expect(await signIn(t, passkey)).toHaveProperty("sessionToken");
    const kept = await t.run(({ db }) => db.query("passkeys").withIndex("by_creation_time").take(256));
    expect(kept).toMatchObject([{ credentialId: passkey.credentialId, relyingPartyId: FIRST }]);
  });

  test("a prompt names no relying party, so the browser takes the page's own hostname", async () => {
    const t = setUp();
    const registration = await t.action(api.auth.registrationOptions, {});
    expect(relyingPartyIn(registration.options)).toEqual({ name: "Jive" });
    const signingIn = await t.action(api.auth.signInOptions, {});
    expect(signingIn.options).not.toHaveProperty("rpId");
    expect(JSON.stringify([registration, signingIn])).not.toContain("unnamed.invalid");
  });

  test.each(LOOKALIKES)("an answer from $name makes no account", async ({ origin }) => {
    const t = setUp();
    const passkey = await createSoftwarePasskey("jive-sh--x.expo.app");
    expect(await refusal(signUp(t, passkey.from(origin)))).toContain("not a preview of this app");
    expect(await opened(t)).toEqual(NOTHING);
  });

  test("the passkey's own hostname is checked, whatever page its answer names", async () => {
    const t = setUp();
    for (const madeFor of [SECOND, "jive.sh", "expo.app", "evil.example"]) {
      const passkey = await createSoftwarePasskey(madeFor);
      expect(await refusal(signUp(t, passkey.from(`https://${FIRST}`)))).toContain("could not be verified");
    }
    expect(await opened(t)).toEqual(NOTHING);
  });

  test("a passkey of one preview opens nothing on another", async () => {
    const t = setUp();
    const passkey = await createSoftwarePasskey(FIRST);
    await signUp(t, passkey);
    const before = await opened(t);
    expect(await refusal(signIn(t, passkey.from(`https://${SECOND}`)))).toContain("could not be verified");
    expect(await opened(t)).toEqual(before);
  });

  test("a passkey that answers rightly for another preview than the one it is kept for is refused, as is one kept for none", async () => {
    for (const madeFor of [{ relyingPartyId: FIRST }, {}]) {
      const t = setUp();
      const passkey = await createSoftwarePasskey(SECOND);
      await store(t, { passkey, madeFor });
      expect(await refusal(signIn(t, passkey))).toContain("made on another preview");
      expect((await opened(t)).sessions).toBe(0);
    }
  });

  test("a change to the account takes a passkey of the preview it is asked on", async () => {
    const t = setUp();
    const passkey = await createSoftwarePasskey(SECOND);
    const { accountId } = await store(t, { passkey, madeFor: { relyingPartyId: FIRST } });
    const sessionToken = crypto.randomUUID();
    const tokenHash = await sha256Hex(sessionToken);
    await t.run(({ db }) => db.insert("sessions", { accountId, tokenHash, origin: "browser", createdAt: 1, expiresAt: Date.now() + 60_000 }));
    const { options } = await t.action(api.keychain.phoneLinkChallenge, { sessionToken });
    expect(options).not.toHaveProperty("rpId");
    const answer = { sessionToken, challenge: challengeIn(options), response: await passkey.signIn(options) };
    expect(await refusal(t.action(api.keychain.openPhoneLink, answer))).toContain("made on another preview");
  });

  test("an Android app's answer is refused, and no website is asked which apps it allows", async () => {
    const realFetch = globalThis.fetch;
    const asked: Array<string> = [];
    const answer = (input: string | URL | Request) => {
      asked.push(new Request(input).url);
      return Promise.resolve(Response.json([]));
    };
    globalThis.fetch = Object.assign(answer, { preconnect: realFetch.preconnect });
    try {
      const passkey = await createSoftwarePasskey(FIRST);
      expect(await refusal(signUp(setUp(), passkey.from("android:apk-key-hash:x")))).toContain("not a preview of this app");
      expect(asked).toEqual([]);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test("a program can't ask to sign in, since there is no one page to send a person to", async () => {
    const t = setUp();
    expect(await refusal(t.action(api.signInRequests.open, {}))).toContain("this server is a preview");
    expect(await t.run(({ db }) => db.query("signInRequests").withIndex("by_creation_time").take(256))).toEqual([]);
  });

  test("only a preview's page may read a check-in's answer", async () => {
    const t = setUp();
    const allowed = async (headers: Record<string, string>) => {
      const responses = [
        await t.fetch("/device-check-in", { method: "OPTIONS", headers }),
        await t.fetch("/device-check-in", { method: "POST", headers, body: "not a check-in" }),
      ];
      return responses.map((response) => Option.fromNullOr(response.headers.get("access-control-allow-origin")));
    };
    for (const hostname of [FIRST, SECOND]) {
      const origin = `https://${hostname}`;
      expect(await allowed({ origin })).toEqual([Option.some(origin), Option.some(origin)]);
    }
    for (const origin of ["https://jive-sh--x.expo.app.evil.example", "https://jive.sh", "null"]) {
      expect(await allowed({ origin })).toEqual([Option.none(), Option.none()]);
    }
    expect(await allowed({})).toEqual([Option.none(), Option.none()]);
  });
});

describe("on production's server", () => {
  beforeEach(() => setVariable("WEBSITE_DOMAIN", Option.some("jive.sh")));

  test("a preview's page is refused, with a passkey of its own or of jive.sh", async () => {
    const t = setUp();
    for (const passkey of [await createSoftwarePasskey(FIRST), (await createSoftwarePasskey("jive.sh")).from(`https://${FIRST}`)]) {
      expect(await refusal(signUp(t, passkey))).toContain("could not be verified");
    }
    expect(await opened(t)).toEqual(NOTHING);
    const passkey = await createSoftwarePasskey("jive.sh");
    await store(t, { passkey, madeFor: {} });
    expect(await refusal(signIn(t, passkey.from(`https://${FIRST}`)))).toContain("could not be verified");
    expect((await opened(t)).sessions).toBe(0);
  });

  test("prompts name jive.sh, a passkey is kept without a hostname, and one kept so signs in", async () => {
    const t = setUp();
    const { options } = await t.action(api.auth.registrationOptions, {});
    expect(relyingPartyIn(options)).toEqual({ name: "Jive", id: "jive.sh" });
    expect((await t.action(api.auth.signInOptions, {})).options).toMatchObject({ rpId: "jive.sh" });
    const passkey = await createSoftwarePasskey("jive.sh");
    await signUp(t, passkey);
    const kept = await t.run(({ db }) => db.query("passkeys").withIndex("by_creation_time").take(256));
    expect(kept.map((row) => "relyingPartyId" in row)).toEqual([false]);
    expect(await signIn(t, passkey)).toHaveProperty("sessionToken");
  });

  test("a check-in's answer names jive.sh whoever asks, and a program is sent to jive.sh", async () => {
    const t = setUp();
    for (const origin of ["https://jive.sh", `https://${FIRST}`]) {
      const response = await t.fetch("/device-check-in", { method: "OPTIONS", headers: { origin } });
      expect(Option.fromNullOr(response.headers.get("access-control-allow-origin"))).toEqual(Option.some("https://jive.sh"));
    }
    expect((await t.action(api.signInRequests.open, {})).loginUrl).toStartWith("https://jive.sh/login?request=");
  });
});
