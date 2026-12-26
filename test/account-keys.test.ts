import { afterEach, beforeEach, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { ConvexError } from "convex/values";
import { Effect } from "effect";
import { api, components } from "../convex/_generated/api";
import accountKeysSchema from "../convex/components/accountKeys/schema";
import { allowedOrigins } from "../convex/model/androidApps";
import { openWithDeploymentKey, sealWithDeploymentKey } from "../convex/model/sealing";
import schema from "../convex/schema";
import { challengeIn, createSoftwarePasskey } from "./support/softwareAuthenticator";
import { present } from "./support/calls";

/** An account's SSH key is the first one stored, and a passkey opens a session only when it verified the person. */

const variables = ["WEBSITE_DOMAIN", "CONNECTION_KEY"];
const before = Object.fromEntries(Object.entries(process.env).filter(([name]) => variables.includes(name)));
const restore = () => {
  for (const name of variables) delete process.env[name];
  Object.assign(process.env, before);
};
beforeEach(() => {
  process.env["WEBSITE_DOMAIN"] = "jive.sh";
  process.env["CONNECTION_KEY"] = `1:${btoa("k".repeat(32))}`;
});
afterEach(restore);

function setUp() {
  const t = convexTest(schema, {
    "../convex/_generated/api.js": () => import("../convex/_generated/api.js"),
    "../convex/auth.ts": () => import("../convex/auth"),
  });
  t.registerComponent("accountKeys", accountKeysSchema, {
    "../convex/components/accountKeys/_generated/server.ts": () => import("../convex/components/accountKeys/_generated/server"),
    "../convex/components/accountKeys/_generated/api.ts": () => import("../convex/components/accountKeys/_generated/api"),
    "../convex/components/accountKeys/ssh.ts": () => import("../convex/components/accountKeys/ssh"),
  });
  return t;
}

async function refusal(call: Promise<unknown>): Promise<unknown> {
  const answer = await call.catch((cause: unknown) => cause);
  if (!(answer instanceof ConvexError)) throw new Error("the call wasn't refused");
  return answer.data;
}

const key = { accountId: "one", publicKey: "ssh-ed25519 AAAA jive.sh", sealedPrivateKey: "a.b", keyVersion: 1 };

test("an account keeps the first SSH key stored for it, whether made here or copied in", async () => {
  const t = setUp();
  const other = { ...key, publicKey: "ssh-ed25519 BBBB jive.sh" };
  const copy = (copied: typeof key) => t.run((ctx) => ctx.runMutation(components.accountKeys.ssh.importExisting, { ...copied, createdAt: 1 }));
  expect(await copy(key)).toBe("copied");
  expect(await copy(key)).toBe("alreadyPresent");
  expect(await refusal(copy(other))).toBe("This account already has a different SSH key in accountKeys.");
  expect(await present(t.run((ctx) => ctx.runQuery(components.accountKeys.ssh.publicKey, { accountId: "one" })))).toEqual({ publicKey: key.publicKey });
  const created = await Promise.all([
    t.action(components.accountKeys.ssh.createKey, { accountId: "two" }),
    t.action(components.accountKeys.ssh.createKey, { accountId: "two" }),
  ]);
  expect(new Set(created.map(({ publicKey }) => publicKey)).size).toBe(1);
});

test("an account without an SSH key signs nothing", async () => {
  const data = new TextEncoder().encode("data").buffer;
  expect(await refusal(setUp().action(components.accountKeys.ssh.sign, { accountId: "none", data }))).toBe(
    "This account has no SSH key yet. Create one first.",
  );
});

test("a passkey that didn't verify the person makes no account and opens no session", async () => {
  const t = setUp();
  const unverified = await createSoftwarePasskey("jive.sh", { verifiesPerson: false });
  const { options } = await t.action(api.auth.registrationOptions, {});
  expect(await refusal(t.action(api.auth.register, { challenge: challengeIn(options), response: await unverified.register(options) }))).toContain(
    "could not be verified",
  );
  expect(await t.run(({ db }) => db.query("accounts").collect())).toEqual([]);

  await t.run(async ({ db }) => {
    const accountId = await db.insert("accounts", { username: "owner", webAuthnUserId: "owner", createdAt: 1 });
    await db.insert("passkeys", { accountId, credentialId: unverified.credentialId, publicKey: unverified.publicKey, createdAt: 1 });
  });
  const signIn = await t.action(api.auth.signInOptions, {});
  expect(await refusal(t.action(api.auth.signIn, { challenge: challengeIn(signIn.options), response: await unverified.signIn(signIn.options) }))).toContain(
    "could not be verified",
  );
  expect(await t.run(({ db }) => db.query("sessions").collect())).toEqual([]);
});

test("a sealed value opens only whole, without a part added to it", async () => {
  const value = await Effect.runPromise(sealWithDeploymentKey("the credential"));
  expect(await Effect.runPromise(openWithDeploymentKey(value))).toBe("the credential");
  for (const sealed of [`${value.sealed}.${value.sealed}`, `${value.sealed}.`, value.sealed.replace(".", "")]) {
    expect(await Effect.runPromise(Effect.flip(openWithDeploymentKey({ ...value, sealed })))).toMatchObject({ _tag: "SealedValueUnreadable" });
  }
});

test("only a response from an Android app has the website asked which apps it allows", async () => {
  const realFetch = globalThis.fetch;
  const asked: string[] = [];
  const answer = (input: string | URL | Request) => {
    asked.push(new Request(input).url);
    return Promise.resolve(Response.json([]));
  };
  globalThis.fetch = Object.assign(answer, { preconnect: realFetch.preconnect });
  const relyingParty = { id: "jive.sh", origin: "https://jive.sh" };
  const originsFor = (clientData: string) => Effect.runPromise(allowedOrigins({ relyingParty, response: { response: { clientDataJSON: btoa(clientData) } } }));
  try {
    for (const clientData of [JSON.stringify({ origin: "https://jive.sh" }), "not json", JSON.stringify({ origin: 1 })])
      expect(await originsFor(clientData)).toEqual(["https://jive.sh"]);
    expect(asked).toEqual([]);
    expect(await originsFor(JSON.stringify({ origin: "android:apk-key-hash:x" }))).toEqual(["https://jive.sh"]);
    expect(asked).toEqual(["https://jive.sh/.well-known/assetlinks.json"]);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("no passkey prompt starts on a deployment that names no website", async () => {
  const t = setUp();
  for (const domain of ["", "unset"]) {
    if (domain === "unset") delete process.env["WEBSITE_DOMAIN"];
    else process.env["WEBSITE_DOMAIN"] = domain;
    await expect(t.action(api.auth.signInOptions, {})).rejects.toThrow("WEBSITE_DOMAIN is not set");
    await expect(t.action(api.auth.registrationOptions, {})).rejects.toThrow("WEBSITE_DOMAIN is not set");
  }
});
