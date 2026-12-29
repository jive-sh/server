import { afterEach, beforeEach, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { queryGeneric } from "convex/server";
import { ConvexError } from "convex/values";
import { api, components, internal } from "../convex/_generated/api";
import accountKeysSchema from "../convex/components/accountKeys/schema";
import { sha256Hex } from "../convex/model/tokens";
import schema from "../convex/schema";
import { Array as Arr, Option } from "effect";
import { maybe, present } from "./support/calls";

/** When a signed-in account gets a token for the billing organization's server, and which reports of that server count. */

const variables = ["CONNECTION_KEY"];
const before = Object.fromEntries(Object.entries(process.env).filter(([name]) => variables.includes(name)));
beforeEach(() => {
  process.env["CONNECTION_KEY"] = `1:${btoa("k".repeat(32))}`;
});
afterEach(() => {
  for (const name of variables) delete process.env[name];
  Object.assign(process.env, before);
});

const UNAVAILABLE = "Billing details aren't available yet.";
const sessionToken = "session";

/** `keyAfterSigning` stands in for the signing key that is active once the token is signed. */
async function setUp(keyAfterSigning: "same" | "replaced" | "sealed again") {
  const t = convexTest(schema, {
    "../convex/_generated/api.js": () => import("../convex/_generated/api.js"),
    "../convex/billing.ts": () => import("../convex/billing"),
    "../convex/http.ts": () => import("../convex/http"),
  });
  t.registerComponent("accountKeys", accountKeysSchema, {
    "../convex/components/accountKeys/_generated/api.ts": () => import("../convex/components/accountKeys/_generated/api"),
    "../convex/components/accountKeys/accessTokenSigningKey.ts": async () => {
      const real = await import("../convex/components/accountKeys/accessTokenSigningKey");
      const active = queryGeneric({
        args: {},
        handler: async (ctx) => {
          const maybeKey = Arr.head(await ctx.db.query("accessTokenSigningKeys").withIndex("by_creation_time").take(256));
          if (Option.isNone(maybeKey)) return;
          const { keyId, keyVersion, sealed, publicKey } = maybeKey.value;
          const kept = { keyId, keyVersion, sealed, publicKey };
          return keyAfterSigning === "same" ? kept : keyAfterSigning === "replaced" ? { ...kept, keyId: "another" } : { ...kept, sealed: "another" };
        },
      });
      return { ...real, active };
    },
  });
  const now = Date.now();
  const tokenHash = await sha256Hex(sessionToken);
  await t.run(async ({ db }) => {
    const accountId = await db.insert("accounts", { username: "owner", webAuthnUserId: "owner", createdAt: now });
    await db.insert("sessions", { accountId, tokenHash, origin: "browser", createdAt: now, expiresAt: now + 60_000 });
    await db.insert("organizations", { name: "jive-sh", convexServer: { hosting: "managed", url: "https://billing.convex.cloud", team: 1 } });
  });
  const requireBilling = (required: boolean) => t.mutation(internal.billing.setManagedOrganizationsNeedBilling, { required });
  const token = () => t.action(api.billing.accessToken, { sessionToken });
  return { t, requireBilling, token };
}

async function refusal(call: Promise<unknown>): Promise<unknown> {
  const answer = await call.catch((cause: unknown) => cause);
  if (!(answer instanceof ConvexError)) throw new Error(`the call wasn't refused: ${String(answer)}`);
  return answer.data;
}

test("a billing token is given only while billing details are required", async () => {
  const { t, requireBilling, token } = await setUp("same");
  expect(await refusal(token())).toBe(UNAVAILABLE);
  // Refused before a key is made for it.
  expect(await maybe(t.query(components.accountKeys.accessTokenSigningKey.active, {}))).toEqual(Option.none());
  await requireBilling(true);
  expect(await token()).toMatchObject({ server: "https://billing.convex.cloud" });
  await requireBilling(false);
  expect(await refusal(token())).toBe(UNAVAILABLE);
});

test("a billing token signed with a key that was replaced meanwhile is refused", async () => {
  for (const keyAfterSigning of ["replaced", "sealed again"] as const) {
    const { requireBilling, token } = await setUp(keyAfterSigning);
    await requireBilling(true);
    expect(await refusal(token()), keyAfterSigning).toBe(UNAVAILABLE);
  }
});

test("the server publishes only the billing verification key after the first billing token is issued", async () => {
  const { t, requireBilling, token } = await setUp("same");
  const jwks = async () => (await t.fetch("/.well-known/jwks.json")).json();
  expect(await jwks()).toEqual({ keys: [] });
  await requireBilling(true);
  await token();
  const key = await present(t.query(components.accountKeys.accessTokenSigningKey.active, {}));
  expect(await jwks()).toEqual({ keys: [key.publicKey] });
});

test("the billing status route refuses a token that doesn't check, and a body without one", async () => {
  const { t } = await setUp("same");
  const post = async (body: string) => (await t.fetch("/billing-status", { method: "POST", body })).status;
  expect(await post(JSON.stringify({ token: "not a token" }))).toBe(403);
  for (const body of ["{}", "not json", JSON.stringify({ token: 1 })]) expect(await post(body)).toBe(400);
});
