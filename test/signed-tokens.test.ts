import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { convexTest } from "convex-test";
import { v } from "convex/values";
import { Effect } from "effect";
import type { FunctionReference } from "convex/server";
import { api, internal } from "../convex/_generated/api";
import accountKeysSchema from "../convex/components/accountKeys/schema";
import { mutation } from "../convex/components/accountKeys/_generated/server";
import { BILLING_STATUS_AUDIENCE, BILLING_STATUS_TOKEN_TYPE, ORGANIZATION_JWKS_PATH } from "../convex/model/billingStatusToken";
import { verifyMachineSignature } from "../convex/model/machineKeys";
import { seal } from "../convex/model/sealing";
import { sha256Hex, toBase64Url } from "../convex/model/tokens";
import { workerRequestMessage } from "../convex/model/workerGrants";
import schema from "../convex/schema";
import { workerSigningFixture } from "./worker-signing-fixture";
import { componentFunction, type Row } from "./support/calls";

/** What each token this server signs or checks is refused for, one reason at a time. */

const workerToken = api.organizations.workerToken;
const accessToken = api.organizations.accessToken;
const keyFields = {
  keyId: v.string(),
  keyVersion: v.number(),
  sealed: v.string(),
  publicKey: v.object({
    kty: v.literal("EC"),
    crv: v.literal("P-256"),
    x: v.string(),
    y: v.string(),
    alg: v.literal("ES256"),
    use: v.literal("sig"),
    kid: v.string(),
  }),
};
const storeKeys: FunctionReference<"mutation", "internal", { organizationId: string; worker: object; access: object }> = componentFunction(
  "accountKeys",
  "fixture",
  "storeKeys",
);
const fixtureModule = {
  /** Replaces both of the component's signing keys. */
  storeKeys: mutation({
    args: { organizationId: v.string(), worker: v.object({ ...keyFields, organization: v.string() }), access: v.object(keyFields) },
    handler: async (ctx, { organizationId, worker, access }) => {
      for (const { _id } of await ctx.db.query("workerSigningKeys").withIndex("by_creation_time").take(256)) await ctx.db.delete(_id);
      for (const { _id } of await ctx.db.query("accessTokenSigningKeys").withIndex("by_creation_time").take(256)) await ctx.db.delete(_id);
      await ctx.db.insert("workerSigningKeys", { ...worker, organizationId });
      await ctx.db.insert("accessTokenSigningKeys", { ...access, createdAt: 1 });
    },
  }),
};

/** A whole second, so a session can end within the second a token is signed in. */
const NOW = Date.UTC(2026, 11, 1);
const DAY = 24 * 60 * 60 * 1000;
const sealing = { version: 1, key: new Uint8Array(32).fill(7) };
const sealingKeyText = (version: number) => `${version}:${btoa(String.fromCharCode(...sealing.key))}`;
const realFetch = globalThis.fetch;
const keyBefore = Object.entries(process.env).filter(([name]) => name === "CONNECTION_KEY");

beforeEach(() => {
  setSystemTime(NOW);
  process.env["CONNECTION_KEY"] = sealingKeyText(1);
});
afterEach(() => {
  setSystemTime();
  globalThis.fetch = realFetch;
  delete process.env["CONNECTION_KEY"];
  Object.assign(process.env, Object.fromEntries(keyBefore));
});

const accessKeyFixture = async () => {
  const { publicKey, keyId } = await workerSigningFixture("jive-sh", sealing);
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const privateKey = toBase64Url(new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey)));
  return { keyId, keyVersion: 1, sealed: await Effect.runPromise(seal(sealing, JSON.stringify({ keyId, privateKey }))), publicKey };
};

/** jive-sh with its owner signed in on a linked computer, and both signing keys. */
async function setUp() {
  const t = convexTest(schema, {
    "../convex/_generated/api.js": () => import("../convex/_generated/api.js"),
    "../convex/organizations.ts": () => import("../convex/organizations"),
    "../convex/billing.ts": () => import("../convex/billing"),
  });
  const component = t.registerComponent("accountKeys", accountKeysSchema, {
    "../convex/components/accountKeys/_generated/server.ts": () => import("../convex/components/accountKeys/_generated/server"),
    "../convex/components/accountKeys/_generated/api.ts": () => import("../convex/components/accountKeys/_generated/api"),
    "../convex/components/accountKeys/workerSigningKeys.ts": () => import("../convex/components/accountKeys/workerSigningKeys"),
    "../convex/components/accountKeys/accessTokenSigningKey.ts": () => import("../convex/components/accountKeys/accessTokenSigningKey"),
    "../convex/components/accountKeys/fixture.ts": () => Promise.resolve(fixtureModule),
  });
  expect(component).toBeDefined();
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const publicKey = toBase64Url(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)));
  const tokenHash = await sha256Hex("owner-session");
  const ids = await t.run(async ({ db }) => {
    const accountId = await db.insert("accounts", { username: "owner", webAuthnUserId: "owner", createdAt: 1 });
    const otherId = await db.insert("accounts", { username: "other", webAuthnUserId: "other", createdAt: 1 });
    const deviceId = await db.insert("linkedDevices", { accountId, kind: "computer", nickname: "Desk", publicKey, trusted: false, firstSeenAt: 1 });
    const sessionId = await db.insert("sessions", { accountId, deviceId, tokenHash, origin: "signInRequest", createdAt: 1, expiresAt: NOW + DAY });
    const organizationId = await db.insert("organizations", {
      name: "jive-sh",
      convexServer: { hosting: "managed", team: 1, url: "https://fixture.convex.cloud" },
    });
    await db.insert("organizationMemberships", { organizationId, accountId, role: "owner" });
    return { accountId, otherId, deviceId, sessionId, organizationId };
  });
  const keys = { worker: await workerSigningFixture("jive-sh", sealing), access: await accessKeyFixture() };
  const store = (stored: { readonly worker: object; readonly access: object }) =>
    t.run(async (ctx) => {
      await ctx.runMutation(storeKeys, { organizationId: ids.organizationId, ...stored });
    });
  await store(keys);
  const signature = async (message: string) =>
    toBase64Url(new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.privateKey, new TextEncoder().encode(message))));
  const workerRequest = {
    organization: "jive-sh" as const,
    purpose: "work" as const,
    signedAt: NOW,
    sessionToken: "owner-session",
    signature: await signature(workerRequestMessage({ organization: "jive-sh", purpose: "work", signedAt: NOW, sessionHash: tokenHash })),
  };
  const grant = () => t.action(workerToken, workerRequest);
  const access = (asked: { readonly deviceBound: true } | Record<string, never> = {}) =>
    t.action(accessToken, { sessionToken: "owner-session", organization: "jive-sh", ...asked });
  return { t, ids, keys, store, grant, access, publicKey, signature };
}

const REFUSED_GRANT = "Worker grant is unavailable.";
const REFUSED_ACCESS = "This organization's server can't be reached with Jive yet.";

test("a worker is granted a token only from a computer of the account, for a server Jive hosts on Convex's cloud", async () => {
  const { t, ids, grant } = await setUp();
  expect((await grant()).expiresAt).toBe(NOW + 600_000);
  const devices: ReadonlyArray<Pick<Row<"linkedDevices">, "kind"> | Pick<Row<"linkedDevices">, "accountId">> = [{ kind: "phone" }, { accountId: ids.otherId }];
  for (const changed of devices) {
    await t.run(({ db }) => db.patch(ids.deviceId, changed));
    await expect(grant()).rejects.toThrow(REFUSED_GRANT);
    await t.run(({ db }) => db.patch(ids.deviceId, { kind: "computer", accountId: ids.accountId }));
  }
  const servers: ReadonlyArray<Pick<Row<"organizations">, "convexServer">> = [
    { convexServer: { hosting: "selfHosted", url: "https://fixture.convex.cloud" } },
    { convexServer: { hosting: "managed", team: 1, url: "https://fixture.example" } },
  ];
  for (const server of servers) {
    await t.run(({ db }) => db.patch(ids.organizationId, server));
    await expect(grant()).rejects.toThrow(REFUSED_GRANT);
  }
});

test("a key sealed under another version of the sealing key signs no worker token and no access token", async () => {
  const { grant, access } = await setUp();
  expect((await access()).expiresAt).toBe(NOW + 600_000);
  process.env["CONNECTION_KEY"] = sealingKeyText(2);
  await expect(grant()).rejects.toThrow(REFUSED_GRANT);
  await expect(access()).rejects.toThrow(REFUSED_ACCESS);
});

test("a sealed key that isn't the one its record names signs no worker token and no access token", async () => {
  const { keys, store, grant, access } = await setUp();
  const other = { worker: await workerSigningFixture("jive-sh", sealing), access: await accessKeyFixture() };
  await store({ worker: { ...keys.worker, sealed: other.worker.sealed }, access: { ...keys.access, sealed: other.access.sealed } });
  await expect(grant()).rejects.toThrow(REFUSED_GRANT);
  await expect(access()).rejects.toThrow(REFUSED_ACCESS);
  const otherOrganization = await workerSigningFixture("other", sealing);
  await store({ ...keys, worker: otherOrganization });
  await expect(grant()).rejects.toThrow(REFUSED_GRANT);
});

test("no token is signed for a session that ends within this second, and none outlives its session", async () => {
  const { t, ids, grant, access } = await setUp();
  await t.run(({ db }) => db.patch(ids.sessionId, { expiresAt: NOW + 500 }));
  await expect(grant()).rejects.toThrow(REFUSED_GRANT);
  await expect(access()).rejects.toThrow(REFUSED_ACCESS);
  await t.run(({ db }) => db.patch(ids.sessionId, { expiresAt: NOW + 60_000 }));
  expect((await grant()).expiresAt).toBe(NOW + 60_000);
  expect((await access()).expiresAt).toBe(NOW + 60_000);
});

test("an access token for a linked computer lasts three minutes, and any other ten", async () => {
  const { access } = await setUp();
  expect((await access({ deviceBound: true })).expiresAt).toBe(NOW + 180_000);
  expect((await access()).expiresAt).toBe(NOW + 600_000);
});

test("a machine key or a signature that can't be read proves nothing", async () => {
  const { publicKey, signature } = await setUp();
  const good = { publicKey, message: "message", signature: await signature("message") };
  expect(await verifyMachineSignature(good)).toBe(true);
  for (const bad of [{ publicKey: "not a key" }, { publicKey: "" }, { signature: "*" }, { signature: "" }, { message: "another" }]) {
    expect(await verifyMachineSignature({ ...good, ...bad })).toBe(false);
  }
});

test("a billing status token is checked with the key its header names, and with no other of the published ones", async () => {
  const { t, ids } = await setUp();
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const published = await crypto.subtle.exportKey("jwk", pair.publicKey);
  const encode = (value: object) => toBase64Url(new TextEncoder().encode(JSON.stringify(value)));
  const iat = NOW / 1000;
  const tokenWith = async (claims: object) => {
    const unsigned = `${encode({ alg: "ES256", typ: BILLING_STATUS_TOKEN_TYPE, kid: "named" })}.${encode({
      iss: "https://fixture.convex.site",
      aud: BILLING_STATUS_AUDIENCE,
      sub: ids.accountId,
      iat,
      exp: iat + 120,
      status: "cardOnFile",
      changedAt: NOW,
      ...claims,
    })}`;
    const signed = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.privateKey, new TextEncoder().encode(unsigned));
    return `${unsigned}.${toBase64Url(new Uint8Array(signed))}`;
  };
  const token = await tokenWith({});
  const serve = (kid: string) => {
    const answer = (input: string | URL | Request) =>
      Promise.resolve(
        String(input instanceof Request ? input.url : input).endsWith(ORGANIZATION_JWKS_PATH)
          ? Response.json({ keys: [{ ...published, kid }] })
          : new Response("", { status: 404 }),
      );
    globalThis.fetch = Object.assign(answer, { preconnect: realFetch.preconnect });
  };
  serve("another");
  expect(await t.action(internal.billing.receiveStatus, { token })).toBe("refused");
  serve("named");
  // Ended, from the future, lasting too long, and from another server.
  for (const claims of [{ iat: iat - 120, exp: iat }, { iat: iat + 61, exp: iat + 120 }, { exp: iat + 301 }, { iss: "https://other.convex.site" }]) {
    expect(await t.action(internal.billing.receiveStatus, { token: await tokenWith(claims) })).toBe("refused");
  }
  expect(await t.action(internal.billing.receiveStatus, { token })).toBe("recorded");
});
