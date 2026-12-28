import { expect, test } from "bun:test";
import { Option } from "effect";
import { convexTest } from "convex-test";
import { internal } from "../convex/_generated/api";
import { oauthAuthorization, oauthCallbackOf } from "../convex/model/connectorOAuth";
import { sha256Hex } from "../convex/model/tokens";
import schema from "../convex/schema";
import { present } from "./support/calls";

const modules = {
  "../convex/_generated/api.js": () => import("../convex/_generated/api.js"),
  "../convex/connectorSignIns.ts": () => import("../convex/connectorSignIns"),
};
const state = "s".repeat(43);

test("OAuth uses the fixed HTTPS callback and S256, and refuses ambiguous provider callbacks", async () => {
  const result = await oauthAuthorization({
    siteUrl: "https://jive-test.convex.site",
    state,
    verifier: "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk",
    driver: {
      authorizationEndpoint: "https://oauth.example/authorize",
      clientId: "client",
      scopes: ["read"],
      parameters: { redirect_uri: "https://wrong.example", code_challenge_method: "plain" },
    },
  });
  const authorization = new URL(result.authorizationUrl);
  expect(result.redirectUri).toBe("https://jive-test.convex.site/connectors/oauth/callback");
  expect(Option.fromNullOr(authorization.searchParams.get("redirect_uri"))).toEqual(Option.some(result.redirectUri));
  expect(Option.fromNullOr(authorization.searchParams.get("code_challenge_method"))).toEqual(Option.some("S256"));
  expect(Option.fromNullOr(authorization.searchParams.get("code_challenge"))).toEqual(Option.some("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"));
  const callback = new URL(result.redirectUri);
  callback.search = new URLSearchParams({ state, code: "one-code" }).toString();
  expect(oauthCallbackOf(callback)).toEqual(Option.some({ state, maybeCode: Option.some("one-code") }));
  callback.searchParams.append("code", "another-code");
  expect(oauthCallbackOf(callback)).toEqual(Option.none());
  callback.search = new URLSearchParams({ state, error: "access_denied" }).toString();
  expect(oauthCallbackOf(callback)).toEqual(Option.some({ state, maybeCode: Option.none() }));
});

test("only an active owner session can complete the OAuth state, and the verifier is removed when it is claimed", async () => {
  const t = convexTest(schema, modules);
  const data = await t.run(async ({ db }) => {
    const createdAt = Date.now();
    const owner = await db.insert("accounts", { username: "owner", webAuthnUserId: "owner", createdAt });
    const organization = await db.insert("organizations", { name: "oauth-fixture" });
    const membership = await db.insert("organizationMemberships", { organizationId: organization, accountId: owner, role: "owner" });
    const session = await db.insert("sessions", { accountId: owner, tokenHash: "fixture-only", origin: "browser", createdAt, expiresAt: createdAt + 60_000 });
    return { owner, organization, session, membership };
  });
  const stateHash = await sha256Hex(state);
  const { membership, ...intent } = data;
  const requestId = "request-fixture";
  await t.mutation(internal.connectorSignIns.storeOAuth, {
    ...intent,
    system: "fixture",
    requestId,
    stateHash,
    inputs: {},
    expiresAt: Date.now() + 60_000,
    authorization: { sealed: "fixture-protected-url", keyVersion: 1 },
    redirectUri: "https://jive-test.convex.site/connectors/oauth/callback",
    verifier: { sealed: "fixture-protected-value", keyVersion: 1 },
  });
  expect(Option.fromNullishOr(await t.mutation(internal.connectorSignIns.claimOAuth, { stateHash: "wrong" }))).toEqual(Option.none());
  await t.run(({ db }) => db.patch(membership, { role: "member" }));
  expect(Option.fromNullishOr(await t.mutation(internal.connectorSignIns.claimOAuth, { stateHash }))).toEqual(Option.none());
  await t.run(({ db }) => db.patch(membership, { role: "owner" }));
  const [one, two] = await Promise.all([
    t.mutation(internal.connectorSignIns.claimOAuth, { stateHash }),
    t.mutation(internal.connectorSignIns.claimOAuth, { stateHash }),
  ]);
  expect([one, two].filter((request) => Option.isSome(Option.fromNullishOr(request)))).toHaveLength(1);
  const row = await present(t.run(({ db }) => db.query("connectorOAuthRequests").withIndex("by_creation_time").unique()));
  expect(row.state).toEqual({ status: "exchanging" });
});

test("Convex OAuth refuses a callback if the organization's recorded managed target changed", async () => {
  const t = convexTest(schema, modules);
  const managedTarget = { name: "oauth-fixture", url: "https://recorded.convex.cloud" };
  const intent = await t.run(async ({ db }) => {
    const createdAt = Date.now();
    const owner = await db.insert("accounts", { username: "owner", webAuthnUserId: "owner", createdAt });
    const organization = await db.insert("organizations", { name: managedTarget.name, convexServer: { hosting: "managed", url: managedTarget.url, team: 1 } });
    const session = await db.insert("sessions", { accountId: owner, tokenHash: "fixture", origin: "browser", createdAt, expiresAt: createdAt + 60_000 });
    await db.insert("organizationMemberships", { organizationId: organization, accountId: owner, role: "owner" });
    return { owner, organization, session };
  });
  const stateHash = await sha256Hex(state);
  expect(
    await t.mutation(internal.connectorSignIns.storeOAuth, {
      ...intent,
      system: "convex",
      requestId: "managed-target-request",
      stateHash,
      inputs: {},
      managedTarget,
      expiresAt: Date.now() + 60_000,
      authorization: { sealed: "fixture-protected-url", keyVersion: 1 },
      redirectUri: "https://jive-test.convex.site/connectors/oauth/callback",
      verifier: { sealed: "fixture-protected-value", keyVersion: 1 },
    }),
  ).toMatchObject({ status: "waiting" });
  await t.run(({ db }) => db.patch(intent.organization, { convexServer: { hosting: "managed", url: "https://different.convex.cloud", team: 1 } }));
  expect(Option.fromNullishOr(await t.mutation(internal.connectorSignIns.claimOAuth, { stateHash }))).toEqual(Option.none());
  await t.run(({ db }) => db.patch(intent.organization, { convexServer: { hosting: "managed", url: managedTarget.url, team: 1 } }));
  expect(await t.mutation(internal.connectorSignIns.claimOAuth, { stateHash })).toMatchObject({ managedTarget });
});
