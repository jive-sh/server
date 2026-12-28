import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { convexTest } from "convex-test";
import { internal } from "../convex/_generated/api";
import { BILLING_STATUS_AUDIENCE, BILLING_STATUS_TOKEN_TYPE, ORGANIZATION_JWKS_PATH } from "../convex/model/billingStatusToken";
import { verifyMachineSignature } from "../convex/model/machineKeys";
import { sha256Hex, toBase64Url } from "../convex/model/tokens";
import schema from "../convex/schema";

/** What each token this server still verifies (machine signatures and billing status tokens) is refused for. */

const NOW = Date.UTC(2026, 11, 1);
const DAY = 24 * 60 * 60 * 1000;
const realFetch = globalThis.fetch;

beforeEach(() => {
  setSystemTime(NOW);
});
afterEach(() => {
  setSystemTime();
  globalThis.fetch = realFetch;
});

async function setUp() {
  const t = convexTest(schema, {
    "../convex/_generated/api.js": () => import("../convex/_generated/api.js"),
    "../convex/billing.ts": () => import("../convex/billing"),
  });
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const publicKey = toBase64Url(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)));
  const tokenHash = await sha256Hex("owner-session");
  const ids = await t.run(async ({ db }) => {
    const accountId = await db.insert("accounts", { username: "owner", webAuthnUserId: "owner", createdAt: 1 });
    const deviceId = await db.insert("linkedDevices", { accountId, kind: "computer", nickname: "Desk", publicKey, trusted: false, firstSeenAt: 1 });
    const sessionId = await db.insert("sessions", { accountId, deviceId, tokenHash, origin: "signInRequest", createdAt: 1, expiresAt: NOW + DAY });
    const organizationId = await db.insert("organizations", {
      name: "jive-sh",
      convexServer: { hosting: "managed", team: 1, url: "https://fixture.convex.cloud" },
    });
    await db.insert("organizationMemberships", { organizationId, accountId, role: "owner" });
    return { accountId, deviceId, sessionId, organizationId };
  });
  const signature = async (message: string) =>
    toBase64Url(new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.privateKey, new TextEncoder().encode(message))));
  return { t, ids, publicKey, signature };
}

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
  for (const claims of [{ iat: iat - 120, exp: iat }, { iat: iat + 61, exp: iat + 120 }, { exp: iat + 301 }, { iss: "https://other.convex.site" }]) {
    expect(await t.action(internal.billing.receiveStatus, { token: await tokenWith(claims) })).toBe("refused");
  }
  expect(await t.action(internal.billing.receiveStatus, { token })).toBe("recorded");
});
