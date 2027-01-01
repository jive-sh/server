import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { queryGeneric } from "convex/server";
import { Array as Arr, Effect, Option, Result } from "effect";
import { api, components, internal } from "../convex/_generated/api";
import accountKeysSchema from "../convex/components/accountKeys/schema";
import { signBillingAccessToken } from "../convex/model/billingAccessToken";
import { JIVE_TOKEN_ISSUER, signEs256Jwt } from "../convex/model/es256Jwt";
import { parseConnectionKey, seal } from "../convex/model/sealing";
import {
  INVALID_SERVICE_RETURN_URL,
  REGISTERED_SERVICES,
  UNLISTED_SERVICE_ORIGIN,
  isJiveServiceOrigin,
  registeredServiceByOrigin,
  resolveRegisteredServiceRequest,
  validateServiceReturnUrl,
} from "../convex/model/serviceSignIn";
import {
  SERVICE_SIGN_IN_JWKS_PATH,
  SERVICE_SIGN_IN_TOKEN_ISSUER,
  SERVICE_SIGN_IN_TOKEN_SECONDS,
  SERVICE_SIGN_IN_TOKEN_TYPE,
  signServiceSignInToken,
  verifyServiceSignInToken,
} from "../convex/model/serviceSignInToken";
import { UNUSABLE_SIGN_IN_REQUEST } from "../convex/model/signInRequests";
import { toBase64Url } from "../convex/model/tokens";
import schema from "../convex/schema";
import { directApproval } from "./support/accounts";
import { maybe, present, publishedKeys, refusal, rememberVariables, tokenParts } from "./support/calls";
import { publicCoordinatesOf } from "./support/publicCoordinates";
import { challengeIn, createSoftwarePasskey, type SoftwarePasskey } from "./support/softwareAuthenticator";

/**
 * Cross-origin sign-in for registered `*.jive.sh` services (`signInRequests:openForService`, `:describe`,
 * `:claimForService`): unlisted origins and off-origin return URLs are refused, passkey ceremonies still run only on
 * `https://jive.sh` with user verification, claiming yields a short-lived audience-bound ES256 JWT verifiable with
 * `/.well-known/jwks.json` and never opens a user session, and `sub` stays immutable across username changes.
 */

const SKILL_SYNC_ORIGIN = "https://skill-sync.jive.sh";
const SKILL_SYNC_RETURN_URL = "https://skill-sync.jive.sh/auth/callback?state=nonce-123";
const TEST_KEY = `1:${btoa("s".repeat(32))}`;

let restoreVariables = () => {};

beforeEach(() => {
  restoreVariables = rememberVariables(["WEBSITE_DOMAIN", "CONNECTION_KEY"]);
  process.env["WEBSITE_DOMAIN"] = "jive.sh";
  process.env["CONNECTION_KEY"] = TEST_KEY;
});

afterEach(() => {
  restoreVariables();
});

function setUp(keyAfterSigning: "same" | "replaced" = "same") {
  const t = convexTest(schema, {
    "../convex/_generated/api.js": () => import("../convex/_generated/api.js"),
    "../convex/accounts.ts": () => import("../convex/accounts"),
    "../convex/auth.ts": () => import("../convex/auth"),
    "../convex/http.ts": () => import("../convex/http"),
    "../convex/signInRequests.ts": () => import("../convex/signInRequests"),
  });
  t.registerComponent("accountKeys", accountKeysSchema, {
    "../convex/components/accountKeys/_generated/api.ts": () => import("../convex/components/accountKeys/_generated/api"),
    "../convex/components/accountKeys/accessTokenSigningKey.ts": async () => {
      const real = await import("../convex/components/accountKeys/accessTokenSigningKey");
      if (keyAfterSigning === "same") return real;
      const active = queryGeneric({
        args: {},
        handler: async (ctx) => {
          const maybeKey = Arr.head(await ctx.db.query("accessTokenSigningKeys").withIndex("by_creation_time").take(256));
          if (Option.isNone(maybeKey)) return;
          const { keyVersion, sealed, publicKey } = maybeKey.value;
          return { keyId: "rotated-key", keyVersion, sealed, publicKey };
        },
      });
      return { ...real, active };
    },
  });

  const registerPasskey = async (
    passkey: SoftwarePasskey,
    approval: { readonly signInRequestId: string; readonly approvalLinkSecret: string } | Record<string, never> = {},
  ) => {
    const { options } = await t.action(api.auth.registrationOptions, {});
    return await t.action(api.auth.register, { challenge: challengeIn(options), response: await passkey.register(options), ...approval });
  };

  const signInWithPasskey = async (
    passkey: SoftwarePasskey,
    approval: { readonly signInRequestId: string; readonly approvalLinkSecret: string } | Record<string, never> = {},
  ) => {
    const { options } = await t.action(api.auth.signInOptions, {});
    return await t.action(api.auth.signIn, { challenge: challengeIn(options), response: await passkey.signIn(options), ...approval });
  };

  const fetchJwks = async () => publishedKeys(await (await t.fetch(SERVICE_SIGN_IN_JWKS_PATH)).json());

  return { t, registerPasskey, signInWithPasskey, fetchJwks };
}

describe("service registry and return URL validation", () => {
  test("lists Skill Sync and refuses any unlisted or non-canonical origin", () => {
    expect(REGISTERED_SERVICES).toContainEqual({ origin: SKILL_SYNC_ORIGIN, name: "Skill Sync" });
    expect(registeredServiceByOrigin(SKILL_SYNC_ORIGIN)).toEqual(Option.some({ origin: SKILL_SYNC_ORIGIN, name: "Skill Sync" }));

    for (const unlisted of [
      "",
      " ",
      "https://jive.sh",
      "https://unknown.jive.sh",
      "https://evil.jive.sh",
      "http://skill-sync.jive.sh",
      "https://skill-sync.jive.sh/",
      "https://skill-sync.jive.sh/auth",
      "https://skill-sync.jive.sh:443",
      "https://skill-sync.jive.sh:8443",
      "https://skill-sync.jive.sh.evil.com",
      "https://evil.skill-sync.jive.sh",
      "https://evil.example",
      "javascript:alert(1)",
    ]) {
      expect(registeredServiceByOrigin(unlisted), unlisted).toEqual(Option.none());
    }

    expect(isJiveServiceOrigin("https://skill-sync.jive.sh")).toBe(true);
    expect(isJiveServiceOrigin("https://jive.sh")).toBe(false);
    expect(isJiveServiceOrigin("http://skill-sync.jive.sh")).toBe(false);
  });

  test("accepts only https return URLs on the service's exact registered origin", () => {
    expect(validateServiceReturnUrl(SKILL_SYNC_ORIGIN, SKILL_SYNC_ORIGIN)).toEqual(Option.some(`${SKILL_SYNC_ORIGIN}/`));
    expect(validateServiceReturnUrl(SKILL_SYNC_RETURN_URL, SKILL_SYNC_ORIGIN)).toEqual(Option.some(SKILL_SYNC_RETURN_URL));
    expect(validateServiceReturnUrl("https://skill-sync.jive.sh/approve?id=1#done", SKILL_SYNC_ORIGIN)).toEqual(
      Option.some("https://skill-sync.jive.sh/approve?id=1#done"),
    );

    const rejected = [
      "",
      "/",
      "/auth/callback",
      "//skill-sync.jive.sh/callback",
      "//evil.com/callback",
      "http://skill-sync.jive.sh/callback",
      "https://jive.sh/callback",
      "https://other.jive.sh/callback",
      "https://evil.example/callback",
      "https://skill-sync.jive.sh.evil.com/callback",
      "https://evil.skill-sync.jive.sh/callback",
      "https://skill-sync.jive.sh:8443/callback",
      "https://skill-sync.jive.sh:443/callback",
      "https://skill-sync.jive.sh@evil.com/callback",
      "https://user:pass@skill-sync.jive.sh/callback",
      "https://skill-sync.jive.sh\\@evil.com",
      "https://skill-sync.jive.sh\\evil",
      "javascript:alert(1)",
      "javascript://skill-sync.jive.sh/%0aalert(1)",
      "data:text/html,<script>alert(1)</script>",
      "blob:https://skill-sync.jive.sh/1234",
      " https://skill-sync.jive.sh/callback",
      "https://skill-sync.jive.sh/callback ",
      "https://skill-sync.jive.sh/callback\r\nLocation: https://evil.com",
      `https://skill-sync.jive.sh/callback${String.fromCharCode(0)}`,
      `${SKILL_SYNC_ORIGIN}/${"a".repeat(2048)}`,
    ];
    for (const candidate of rejected) {
      expect(validateServiceReturnUrl(candidate, SKILL_SYNC_ORIGIN), candidate).toEqual(Option.none());
    }

    // A service's return URL never resolves against another registered service's origin.
    const services = [
      { origin: "https://skill-sync.jive.sh", name: "Skill Sync" },
      { origin: "https://other.jive.sh", name: "Other Service" },
    ];
    expect(resolveRegisteredServiceRequest({ origin: "https://skill-sync.jive.sh", returnUrl: "https://other.jive.sh/cb" }, services)).toEqual(Option.none());
  });
});

describe("service sign-in flow", () => {
  test("refuses unlisted origins and off-origin return URLs without storing a request", async () => {
    const { t } = setUp();

    for (const origin of ["https://unknown.jive.sh", "https://jive.sh", "https://evil.example", "http://skill-sync.jive.sh", `${SKILL_SYNC_ORIGIN}/`]) {
      expect(await refusal(t.action(api.signInRequests.openForService, { origin, returnUrl: `${origin}/callback` }))).toBe(UNLISTED_SERVICE_ORIGIN);
    }

    for (const returnUrl of [
      "https://evil.example/callback",
      "https://skill-sync.jive.sh.evil.com/callback",
      "https://evil.skill-sync.jive.sh/callback",
      "https://jive.sh/callback",
      "http://skill-sync.jive.sh/callback",
      "https://skill-sync.jive.sh:8443/callback",
      "https://skill-sync.jive.sh@evil.com/callback",
      "https://skill-sync.jive.sh\\@evil.com",
      "javascript:alert(1)",
      "//evil.com/callback",
    ]) {
      expect(await refusal(t.action(api.signInRequests.openForService, { origin: SKILL_SYNC_ORIGIN, returnUrl }))).toBe(INVALID_SERVICE_RETURN_URL);
    }

    expect(await t.run(({ db }) => db.query("signInRequests").withIndex("by_creation_time").take(16))).toEqual([]);
  });

  test("shows the server-verified service name and return URL, approves only via passkey on jive.sh, and claims an ES256 JWT with no session", async () => {
    const { t, registerPasskey, signInWithPasskey, fetchJwks } = setUp();
    const passkey = await createSoftwarePasskey("jive.sh");
    await registerPasskey(passkey);

    const request = await t.action(api.signInRequests.openForService, {
      origin: SKILL_SYNC_ORIGIN,
      returnUrl: SKILL_SYNC_RETURN_URL,
    });
    expect(request.claimSecret).toStartWith("jive_claim_");
    expect(request.loginUrl).toStartWith(`https://jive.sh/login?request=${request.requestId}&approval=`);
    // The return URL is stored and verified on the server, never carried in the approval link.
    expect(new URL(request.loginUrl).searchParams.get("returnUrl")).toBeNull();
    expect(Object.keys(request).sort()).toEqual(["claimSecret", "expiresAt", "loginUrl", "requestId"]);

    // The approval page receives the server-verified name and return URL, with no empty machine fields.
    expect(await present(t.query(api.signInRequests.describe, { requestId: request.requestId }))).toEqual({
      status: "pending",
      callers: [],
      requestedAt: expect.any(Number),
      service: {
        name: "Skill Sync",
        origin: SKILL_SYNC_ORIGIN,
        returnUrl: SKILL_SYNC_RETURN_URL,
      },
    });

    // CLI callers cannot be attached to a service request.
    expect(
      await t.action(api.signInRequests.addCaller, {
        requestId: request.requestId,
        claimSecret: request.claimSecret,
        caller: { programs: ["jive"], executableNames: ["jive"] },
      }),
    ).toBe("gone");

    // Pending before passkey approval, and polling creates no signing key yet.
    expect(await t.action(api.signInRequests.claimForService, { requestId: request.requestId, claimSecret: request.claimSecret })).toEqual({
      status: "pending",
    });
    expect(await maybe(t.query(components.accountKeys.accessTokenSigningKey.active, {}))).toEqual(Option.none());

    // A passkey response from the service's own origin (off https://jive.sh) is refused.
    expect(await refusal(signInWithPasskey(passkey.from(SKILL_SYNC_ORIGIN), directApproval(request)))).toContain("could not be verified");
    // Missing or wrong approval link secret is refused.
    expect(await refusal(signInWithPasskey(passkey, { signInRequestId: request.requestId, approvalLinkSecret: "wrong-secret" }))).toBe(
      UNUSABLE_SIGN_IN_REQUEST,
    );
    expect(await t.action(api.signInRequests.claimForService, { requestId: request.requestId, claimSecret: request.claimSecret })).toEqual({
      status: "pending",
    });

    // Passkey approval on https://jive.sh succeeds and returns the validated return URL to the approval page.
    const approved = await signInWithPasskey(passkey, directApproval(request));
    expect(approved.returnUrl).toBe(SKILL_SYNC_RETURN_URL);

    const sessionsBeforeClaim = await t.run(({ db }) => db.query("sessions").withIndex("by_creation_time").take(64));

    // A service request can never be claimed through the CLI session endpoint.
    expect(await t.action(api.signInRequests.claim, { requestId: request.requestId, claimSecret: request.claimSecret })).toEqual({ status: "gone" });
    expect(await t.action(api.signInRequests.claimForService, { requestId: request.requestId, claimSecret: "jive_claim_wrong" })).toEqual({ status: "gone" });

    // Claiming returns a short-lived ES256 JWT and creates NO user session.
    const claimed = await t.action(api.signInRequests.claimForService, { requestId: request.requestId, claimSecret: request.claimSecret });
    expect(claimed.status).toBe("approved");
    if (claimed.status !== "approved") throw new Error("expected approved");
    expect("sessionToken" in claimed).toBe(false);

    const sessionsAfterClaim = await t.run(({ db }) => db.query("sessions").withIndex("by_creation_time").take(64));
    expect(sessionsAfterClaim).toEqual(sessionsBeforeClaim);
    expect(sessionsAfterClaim.every((session) => session.origin === "browser")).toBe(true);
    // The JWT cannot be used as a Jive session token.
    expect(await maybe(t.query(api.accounts.me, { sessionToken: claimed.token }))).toEqual(Option.none());

    // Single-use claim: claiming again or describing after claim returns gone / null.
    expect(await t.action(api.signInRequests.claimForService, { requestId: request.requestId, claimSecret: request.claimSecret })).toEqual({ status: "gone" });
    expect(await maybe(t.query(api.signInRequests.describe, { requestId: request.requestId }))).toEqual(Option.none());

    // Verify the JWT cryptographically against GET /.well-known/jwks.json.
    const jwks = await fetchJwks();
    expect(jwks.keys).toHaveLength(1);
    const { header, claims } = tokenParts(claimed.token);
    expect(header).toMatchObject({ alg: "ES256", typ: SERVICE_SIGN_IN_TOKEN_TYPE });
    expect(claims).toMatchObject({ iss: SERVICE_SIGN_IN_TOKEN_ISSUER, aud: SKILL_SYNC_ORIGIN });

    const verified = await Effect.runPromise(
      verifyServiceSignInToken({ token: claimed.token, expectedAudience: SKILL_SYNC_ORIGIN, jwks }),
    );
    const account = await present(
      t.run(({ db }) =>
        db
          .query("accounts")
          .withIndex("by_username", (q) => q.eq("username", approved.username))
          .unique(),
      ),
    );
    expect(verified.accountId).toBe(account._id);
    expect(verified.audience).toBe(SKILL_SYNC_ORIGIN);
    expect(verified.issuer).toBe(SERVICE_SIGN_IN_TOKEN_ISSUER);
    expect(verified.expiresAt).toBe(claimed.expiresAt);
    expect(verified.expiresAt - verified.issuedAt).toBe(SERVICE_SIGN_IN_TOKEN_SECONDS * 1000);

    // A token issued for Skill Sync does not verify for another service's audience.
    for (const otherAudience of ["https://other.jive.sh", "https://jive.sh", "jive-billing:jive-sh", ""]) {
      const outcome = await Effect.runPromise(
        Effect.result(verifyServiceSignInToken({ token: claimed.token, expectedAudience: otherAudience, jwks })),
      );
      expect(Result.isFailure(outcome), otherAudience).toBe(true);
    }
  });

  test("the JWT subject stays identical across a username change", async () => {
    const { t, registerPasskey, signInWithPasskey, fetchJwks } = setUp();
    const passkey = await createSoftwarePasskey("jive.sh");
    const initial = await registerPasskey(passkey);

    const firstRequest = await t.action(api.signInRequests.openForService, {
      origin: SKILL_SYNC_ORIGIN,
      returnUrl: `${SKILL_SYNC_ORIGIN}/cb?step=1`,
    });
    await signInWithPasskey(passkey, directApproval(firstRequest));
    const firstClaim = await t.action(api.signInRequests.claimForService, {
      requestId: firstRequest.requestId,
      claimSecret: firstRequest.claimSecret,
    });
    if (firstClaim.status !== "approved") throw new Error("expected first claim approved");

    const jwks = await fetchJwks();
    const firstVerified = await Effect.runPromise(
      verifyServiceSignInToken({ token: firstClaim.token, expectedAudience: SKILL_SYNC_ORIGIN, jwks }),
    );

    // Change the account's username.
    const renamed = `renamed-${crypto.randomUUID().slice(0, 12)}`;
    await t.mutation(api.accounts.setUsername, { sessionToken: initial.sessionToken, username: renamed });
    expect((await present(t.query(api.accounts.me, { sessionToken: initial.sessionToken }))).username).toBe(renamed);

    // Sign in again through a second service request and verify `sub` is unchanged.
    const secondRequest = await t.action(api.signInRequests.openForService, {
      origin: SKILL_SYNC_ORIGIN,
      returnUrl: `${SKILL_SYNC_ORIGIN}/cb?step=2`,
    });
    const secondApproval = await signInWithPasskey(passkey, directApproval(secondRequest));
    expect(secondApproval.username).toBe(renamed);
    expect(secondApproval.returnUrl).toBe(`${SKILL_SYNC_ORIGIN}/cb?step=2`);
    const secondClaim = await t.action(api.signInRequests.claimForService, {
      requestId: secondRequest.requestId,
      claimSecret: secondRequest.claimSecret,
    });
    if (secondClaim.status !== "approved") throw new Error("expected second claim approved");

    const secondVerified = await Effect.runPromise(
      verifyServiceSignInToken({ token: secondClaim.token, expectedAudience: SKILL_SYNC_ORIGIN, jwks }),
    );
    expect(secondVerified.accountId).toBe(firstVerified.accountId);
    expect(secondVerified.accountId).not.toBe(renamed);
    expect(secondVerified.accountId).not.toBe(initial.username);
    expect(secondVerified.jwtId).not.toBe(firstVerified.jwtId);
  });

  test("registering a new passkey from the login page approves a service request and returns its validated return URL", async () => {
    const { t, registerPasskey, fetchJwks } = setUp();
    const request = await t.action(api.signInRequests.openForService, {
      origin: SKILL_SYNC_ORIGIN,
      returnUrl: SKILL_SYNC_RETURN_URL,
    });

    const registered = await registerPasskey(await createSoftwarePasskey("jive.sh"), directApproval(request));
    expect(registered.returnUrl).toBe(SKILL_SYNC_RETURN_URL);

    const claimed = await t.action(api.signInRequests.claimForService, { requestId: request.requestId, claimSecret: request.claimSecret });
    if (claimed.status !== "approved") throw new Error("expected approved");
    const verified = await Effect.runPromise(
      verifyServiceSignInToken({ token: claimed.token, expectedAudience: SKILL_SYNC_ORIGIN, jwks: await fetchJwks() }),
    );
    const account = await present(
      t.run(({ db }) =>
        db
          .query("accounts")
          .withIndex("by_username", (q) => q.eq("username", registered.username))
          .unique(),
      ),
    );
    expect(verified.accountId).toBe(account._id);
  });

  test("refuses an approval without user verification, refuses claiming a CLI request, and enforces single-use / expiry / passkey validity", async () => {
    const { t, registerPasskey, signInWithPasskey } = setUp();
    const unverified = await createSoftwarePasskey("jive.sh", { verifiesPerson: false });
    await t.run(async ({ db }) => {
      const accountId = await db.insert("accounts", { username: "uv-owner", webAuthnUserId: "uv-owner", createdAt: 1 });
      await db.insert("passkeys", { accountId, credentialId: unverified.credentialId, publicKey: unverified.publicKey, createdAt: 1 });
    });

    const uvRequest = await t.action(api.signInRequests.openForService, { origin: SKILL_SYNC_ORIGIN, returnUrl: SKILL_SYNC_RETURN_URL });
    expect(await refusal(signInWithPasskey(unverified, directApproval(uvRequest)))).toContain("could not be verified");
    expect(await t.action(api.signInRequests.claimForService, { requestId: uvRequest.requestId, claimSecret: uvRequest.claimSecret })).toEqual({
      status: "pending",
    });

    // A CLI sign-in request cannot be claimed via claimForService.
    const passkey = await createSoftwarePasskey("jive.sh");
    await registerPasskey(passkey);
    const cliRequest = await t.action(api.signInRequests.open, {});
    const cliApproval = await signInWithPasskey(passkey, directApproval(cliRequest));
    expect("returnUrl" in cliApproval).toBe(false);
    expect(await t.action(api.signInRequests.claimForService, { requestId: cliRequest.requestId, claimSecret: cliRequest.claimSecret })).toEqual({
      status: "gone",
    });

    // Concurrent claims on the same approved service request yield at most one token.
    const raceRequest = await t.action(api.signInRequests.openForService, { origin: SKILL_SYNC_ORIGIN, returnUrl: SKILL_SYNC_RETURN_URL });
    await signInWithPasskey(passkey, directApproval(raceRequest));
    const race = await Promise.all([
      t.action(api.signInRequests.claimForService, { requestId: raceRequest.requestId, claimSecret: raceRequest.claimSecret }),
      t.action(api.signInRequests.claimForService, { requestId: raceRequest.requestId, claimSecret: raceRequest.claimSecret }),
    ]);
    expect(race.filter((outcome) => outcome.status === "approved")).toHaveLength(1);
    expect(race.filter((outcome) => outcome.status === "gone")).toHaveLength(1);

    // An expired service request cannot be described, approved, or claimed.
    const expiredRequest = await t.action(api.signInRequests.openForService, { origin: SKILL_SYNC_ORIGIN, returnUrl: SKILL_SYNC_RETURN_URL });
    await t.run(async ({ db }) => {
      const maybeId = Option.fromNullOr(db.normalizeId("signInRequests", expiredRequest.requestId));
      if (Option.isSome(maybeId)) await db.patch(maybeId.value, { expiresAt: Date.now() - 1 });
    });
    expect(await maybe(t.query(api.signInRequests.describe, { requestId: expiredRequest.requestId }))).toEqual(Option.none());
    expect(await refusal(signInWithPasskey(passkey, directApproval(expiredRequest)))).toBe(UNUSABLE_SIGN_IN_REQUEST);
    expect(await t.action(api.signInRequests.claimForService, { requestId: expiredRequest.requestId, claimSecret: expiredRequest.claimSecret })).toEqual({
      status: "gone",
    });

    // Deleting the approving passkey before claim invalidates the claim.
    const revokedPasskeyRequest = await t.action(api.signInRequests.openForService, { origin: SKILL_SYNC_ORIGIN, returnUrl: SKILL_SYNC_RETURN_URL });
    await signInWithPasskey(passkey, directApproval(revokedPasskeyRequest));
    await t.run(async ({ db }) => {
      const maybeRow = Option.fromNullOr(
        await db
          .query("passkeys")
          .withIndex("by_credential_id", (q) => q.eq("credentialId", passkey.credentialId))
          .unique(),
      );
      if (Option.isSome(maybeRow)) await db.delete(maybeRow.value._id);
    });
    expect(
      await t.action(api.signInRequests.claimForService, {
        requestId: revokedPasskeyRequest.requestId,
        claimSecret: revokedPasskeyRequest.claimSecret,
      }),
    ).toEqual({ status: "gone" });
  });

  test("refuses issuing a service token if the signing key rotated mid-claim without burning the request", async () => {
    const { t, registerPasskey, signInWithPasskey } = setUp("replaced");
    const passkey = await createSoftwarePasskey("jive.sh");
    await registerPasskey(passkey);
    const request = await t.action(api.signInRequests.openForService, { origin: SKILL_SYNC_ORIGIN, returnUrl: SKILL_SYNC_RETURN_URL });
    await signInWithPasskey(passkey, directApproval(request));

    expect(await refusal(t.action(api.signInRequests.claimForService, { requestId: request.requestId, claimSecret: request.claimSecret }))).toBe(
      "Sign-in proof token could not be issued.",
    );
    // Request was not burned by the failed signing attempt.
    expect(await present(t.query(api.signInRequests.describe, { requestId: request.requestId }))).toMatchObject({ status: "approved" });
  });

  test("deleting an expired service request cleans up cleanly", async () => {
    const { t } = setUp();
    const request = await t.action(api.signInRequests.openForService, { origin: SKILL_SYNC_ORIGIN, returnUrl: SKILL_SYNC_RETURN_URL });
    const id = await present(t.run(({ db }) => Promise.resolve(db.normalizeId("signInRequests", request.requestId))));
    await t.mutation(internal.signInRequests.deleteRequest, { id });
    expect(await maybe(t.query(api.signInRequests.describe, { requestId: request.requestId }))).toEqual(Option.none());
  });
});

describe("service sign-in JWT verification hardening", () => {
  test("distinguishes audiences, rejects billing tokens signed by the same key, and rejects expired, future, overlong or tampered tokens", async () => {
    const sealingKey = await Effect.runPromise(parseConnectionKey(Option.some(TEST_KEY)));
    const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const otherPair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const privateKey = toBase64Url(new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey)));
    const otherPrivateKey = toBase64Url(new Uint8Array(await crypto.subtle.exportKey("pkcs8", otherPair.privateKey)));
    const signingKey = {
      keyId: "service-key-1",
      keyVersion: sealingKey.version,
      sealed: await Effect.runPromise(seal(sealingKey, JSON.stringify({ keyId: "service-key-1", privateKey }))),
    };
    const jwks = {
      keys: [{ kty: "EC", crv: "P-256", ...(await publicCoordinatesOf(pair.publicKey)), kid: "service-key-1", alg: "ES256", use: "sig" }],
    };

    const now = Date.UTC(2027, 0, 1, 12, 0, 0);
    const { token } = await Effect.runPromise(
      signServiceSignInToken({ signingKey, sealingKey, audience: SKILL_SYNC_ORIGIN, account: "acct-stable-1", now, jwtId: "jwt-1" }),
    );
    expect(await Effect.runPromise(verifyServiceSignInToken({ token, expectedAudience: SKILL_SYNC_ORIGIN, jwks, now }))).toEqual({
      accountId: "acct-stable-1",
      audience: SKILL_SYNC_ORIGIN,
      issuer: JIVE_TOKEN_ISSUER,
      issuedAt: now,
      expiresAt: now + SERVICE_SIGN_IN_TOKEN_SECONDS * 1000,
      jwtId: "jwt-1",
    });

    // Another service's audience is refused.
    expect(
      Result.isFailure(await Effect.runPromise(Effect.result(verifyServiceSignInToken({ token, expectedAudience: "https://other.jive.sh", jwks, now })))),
    ).toBe(true);

    // Expired token is refused.
    expect(
      Result.isFailure(
        await Effect.runPromise(
          Effect.result(verifyServiceSignInToken({ token, expectedAudience: SKILL_SYNC_ORIGIN, jwks, now: now + SERVICE_SIGN_IN_TOKEN_SECONDS * 1000 })),
        ),
      ),
    ).toBe(true);

    // A billing access token signed with the exact same key is refused.
    const billing = await Effect.runPromise(
      signBillingAccessToken({
        signingKey,
        sealingKey,
        organization: "jive-sh",
        account: "acct-stable-1",
        now,
        sessionExpiresAt: now + 600_000,
      }),
    );
    const billingVerified = await Effect.runPromise(
      Effect.result(verifyServiceSignInToken({ token: billing.token, expectedAudience: "jive-billing:jive-sh", jwks, now })),
    );
    expect(Result.isFailure(billingVerified)).toBe(true);

    const iat = Math.floor(now / 1000);
    const badTokens = [
      // Wrong signing key with matching kid
      await signEs256Jwt({
        privateKey: otherPrivateKey,
        keyId: "service-key-1",
        typ: SERVICE_SIGN_IN_TOKEN_TYPE,
        claims: { iss: JIVE_TOKEN_ISSUER, aud: SKILL_SYNC_ORIGIN, sub: "acct-1", iat, exp: iat + 600, jti: "j-1" },
      }),
      // Unknown kid
      await signEs256Jwt({
        privateKey,
        keyId: "unknown-key",
        typ: SERVICE_SIGN_IN_TOKEN_TYPE,
        claims: { iss: JIVE_TOKEN_ISSUER, aud: SKILL_SYNC_ORIGIN, sub: "acct-1", iat, exp: iat + 600, jti: "j-2" },
      }),
      // Wrong typ
      await signEs256Jwt({
        privateKey,
        keyId: "service-key-1",
        typ: "JWT",
        claims: { iss: JIVE_TOKEN_ISSUER, aud: SKILL_SYNC_ORIGIN, sub: "acct-1", iat, exp: iat + 600, jti: "j-3" },
      }),
      // Wrong issuer
      await signEs256Jwt({
        privateKey,
        keyId: "service-key-1",
        typ: SERVICE_SIGN_IN_TOKEN_TYPE,
        claims: { iss: "https://evil.example", aud: SKILL_SYNC_ORIGIN, sub: "acct-1", iat, exp: iat + 600, jti: "j-4" },
      }),
      // Future iat beyond skew
      await signEs256Jwt({
        privateKey,
        keyId: "service-key-1",
        typ: SERVICE_SIGN_IN_TOKEN_TYPE,
        claims: { iss: JIVE_TOKEN_ISSUER, aud: SKILL_SYNC_ORIGIN, sub: "acct-1", iat: iat + 61, exp: iat + 600, jti: "j-5" },
      }),
      // Lifetime longer than 10 minutes
      await signEs256Jwt({
        privateKey,
        keyId: "service-key-1",
        typ: SERVICE_SIGN_IN_TOKEN_TYPE,
        claims: { iss: JIVE_TOKEN_ISSUER, aud: SKILL_SYNC_ORIGIN, sub: "acct-1", iat, exp: iat + SERVICE_SIGN_IN_TOKEN_SECONDS + 1, jti: "j-6" },
      }),
      // Tampered signature
      `${token.slice(0, -1)}${token.endsWith("A") ? "B" : "A"}`,
      "not.a.jwt",
    ];

    for (const candidate of badTokens) {
      expect(
        Result.isFailure(await Effect.runPromise(Effect.result(verifyServiceSignInToken({ token: candidate, expectedAudience: SKILL_SYNC_ORIGIN, jwks, now })))),
        candidate,
      ).toBe(true);
    }
  });
});
