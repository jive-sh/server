import { afterEach, describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { Effect, Option } from "effect";
import { api, internal } from "../convex/_generated/api";
import schema from "../convex/schema";
import { MANAGED_REFUSALS } from "../convex/model/billing";
import { BILLING_ACCESS_TOKEN_TYPE, billingAccessAudience, signBillingAccessToken } from "../convex/model/billingAccessToken";
import {
  BILLING_STATUS_AUDIENCE,
  BILLING_STATUS_TOKEN_TYPE,
  ORGANIZATION_JWKS_PATH,
  readBillingStatusToken,
  siteUrlOf,
  verifyBillingStatusToken,
} from "../convex/model/billingStatusToken";
import { JIVE_TOKEN_ISSUER } from "../convex/model/es256Jwt";
import { parseConnectionKey, seal } from "../convex/model/sealing";
import { fromBase64Url, sha256Hex, toBase64Url } from "../convex/model/tokens";
import { answerRequests, emptyResponse, firstOf, nthOf, present } from "./support/calls";
import { publicCoordinatesOf } from "./support/publicCoordinates";

/**
 * Billing details before a managed organization (`model/billing.ts`): off by default, so only a platform admin creates a
 * managed organization; once on, any account whose billing status Jive's billing organization reported as `cardOnFile`
 * may too. A status is set only by a token that checks against the billing organization's published key.
 */

const modules = {
  "../convex/_generated/api.js": () => import("../convex/_generated/api.js"),
  "../convex/billing.ts": () => import("../convex/billing"),
  "../convex/organizations.ts": () => import("../convex/organizations"),
  "../convex/organizationCreations.ts": () => import("../convex/organizationCreations"),
};

const BILLING_SERVER = "https://billing-org-1.convex.cloud";
const BILLING_SITE = "https://billing-org-1.convex.site";

async function setUp() {
  const t = convexTest(schema, modules);
  const now = Date.now();
  const listed = await t.run(async (ctx) => {
    await ctx.db.insert("organizations", { name: "jive-sh", convexServer: { hosting: "managed", url: BILLING_SERVER, team: 1 } });
    return await Promise.all(
      ["admin", "person"].map(async (username) => {
        const accountId = await ctx.db.insert("accounts", {
          username,
          webAuthnUserId: `${username}-handle`,
          createdAt: now,
          ...(username === "admin" ? { platformRole: "admin" as const } : {}),
        });
        const sessionToken = `${username}-session`;
        await ctx.db.insert("sessions", { accountId, tokenHash: await sha256Hex(sessionToken), origin: "browser", createdAt: now, expiresAt: now + 60_000 });
        return { accountId, sessionToken };
      }),
    );
  });
  const admin = firstOf(listed);
  const person = nthOf(listed, 1);
  return { t, admin: admin, person: person };
}

type Fixture = Awaited<ReturnType<typeof setUp>>;

const sampleRepository = (seed: number, name = `repo-${seed}`) => ({
  owner: `owner-${seed}`,
  name,
  immutableId: String(100_000 + seed),
  ownerImmutableId: String(200_000 + seed),
});

const reserveManaged = (t: Fixture["t"], account: Fixture["person"], name: string, seed = 1) =>
  t.mutation(internal.organizationCreations.reserve, { sessionToken: account.sessionToken, name, repository: sampleRepository(seed, name) });

const requireBilling = (t: Fixture["t"], required: boolean) => t.mutation(internal.billing.setManagedOrganizationsNeedBilling, { required });

/** A P-256 key pair standing in for the billing organization's `WORKER_SIGNING_KEY`, and its published key set. */
async function billingKey(kid = "worker-test") {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const jwks = { keys: [{ kty: "EC", crv: "P-256", ...(await publicCoordinatesOf(pair.publicKey)), kid, alg: "ES256", use: "sig" }] };
  const signWith = async (header: Readonly<Record<string, unknown>>, claims: Readonly<Record<string, unknown>>) => {
    const encode = (value: unknown) => toBase64Url(new TextEncoder().encode(JSON.stringify(value)));
    const unsigned = `${encode({ alg: "ES256", typ: BILLING_STATUS_TOKEN_TYPE, kid, ...header })}.${encode(claims)}`;
    const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.privateKey, new TextEncoder().encode(unsigned));
    return `${unsigned}.${toBase64Url(new Uint8Array(signature))}`;
  };
  return { jwks, signWith, sign: ({ claims }: { readonly claims: Readonly<Record<string, unknown>> }) => signWith({}, claims) };
}

const statusClaims = ({ account, ...claims }: Readonly<Record<string, unknown>> & { readonly account: string }, now = Date.now()) => {
  const iat = Math.floor(now / 1000);
  return { iss: BILLING_SITE, aud: BILLING_STATUS_AUDIENCE, sub: account, iat, exp: iat + 120, status: "cardOnFile", changedAt: Date.now(), ...claims };
};

let restoreFetch = () => {};
afterEach(() => {
  restoreFetch();
});

/** Serves `jwks` as the billing organization's published key set, and nothing else. */
const serveJwks = (jwks: unknown) => {
  restoreFetch = answerRequests(({ url }) => (url === BILLING_SITE + ORGANIZATION_JWKS_PATH ? Response.json(jwks) : emptyResponse(404)));
};

describe("the managed creation gate", () => {
  test("off by default: only a platform admin may create a managed organization, whatever the account's billing status", async () => {
    const { t, admin, person } = await setUp();
    await t.run((ctx) => ctx.db.patch(person.accountId, { billing: { status: "cardOnFile", changedAt: 1 } }));
    expect(await t.query(api.billing.mine, { sessionToken: person.sessionToken })).toEqual({
      required: false,
      managed: { status: "comingSoon" },
      status: "cardOnFile",
    });
    await expect(reserveManaged(t, person, "persons-managed")).rejects.toThrow(MANAGED_REFUSALS.comingSoon);
    await expect(
      t.action(api.organizations.create, {
        sessionToken: person.sessionToken,
        name: "persons-managed",
        convexServer: { hosting: "managed" },
        repository: sampleRepository(10, "persons-managed"),
      }),
    ).rejects.toThrow(MANAGED_REFUSALS.comingSoon);
    expect((await t.query(api.billing.mine, { sessionToken: admin.sessionToken })).managed).toEqual({ status: "allowed" });
    await expect(t.action(api.billing.accessToken, { sessionToken: person.sessionToken })).rejects.toThrow("Billing details aren't available yet.");
  });

  test("on: an account needs billing details on file; a failed payment or a removed card refuses again; an admin never needs them", async () => {
    const { t, admin, person } = await setUp();
    await requireBilling(t, true);
    const refusedEverywhere = async (message: string) => {
      await expect(
        t.action(api.organizations.create, {
          sessionToken: person.sessionToken,
          name: "persons-managed",
          convexServer: { hosting: "managed" },
          repository: sampleRepository(11, "persons-managed"),
        }),
      ).rejects.toThrow(message);
      await expect(reserveManaged(t, person, "persons-managed", 11)).rejects.toThrow(message);
      await expect(
        t.mutation(internal.organizations.insert, {
          name: "persons-managed",
          convexServer: { hosting: "managed", url: "https://persons.convex.cloud", team: 1 },
          createdByAccountId: person.accountId,
          sessionToken: person.sessionToken,
          repository: sampleRepository(11, "persons-managed"),
        }),
      ).rejects.toThrow(message);
      expect(await t.run((ctx) => ctx.db.query("organizationCreations").withIndex("by_creation_time").take(256))).toEqual([]);
    };
    await refusedEverywhere(MANAGED_REFUSALS.needsBilling);
    expect(await t.query(api.billing.mine, { sessionToken: person.sessionToken })).toEqual({
      required: true,
      managed: { status: "needsBilling" },
      server: BILLING_SERVER,
    });

    await t.mutation(internal.billing.recordStatus, { account: person.accountId, status: "paymentFailed", changedAt: 10 });
    await refusedEverywhere(MANAGED_REFUSALS.paymentFailed);
    await t.mutation(internal.billing.recordStatus, { account: person.accountId, status: "none", changedAt: 20 });
    await refusedEverywhere(MANAGED_REFUSALS.needsBilling);

    await t.mutation(internal.billing.recordStatus, { account: person.accountId, status: "cardOnFile", changedAt: 30 });
    expect((await t.query(api.billing.mine, { sessionToken: person.sessionToken })).managed).toEqual({ status: "allowed" });
    expect(await reserveManaged(t, person, "persons-managed")).toMatchObject({ status: "pending" });
    expect((await t.query(api.billing.mine, { sessionToken: admin.sessionToken })).managed).toEqual({ status: "allowed" });

    // Self-hosted needs nothing, on or off.
    await t.mutation(internal.billing.recordStatus, { account: person.accountId, status: "none", changedAt: 40 });
    await t.mutation(internal.organizations.insert, {
      name: "persons-own",
      convexServer: { hosting: "selfHosted", url: "https://persons-own.example" },
      createdByAccountId: person.accountId,
      sessionToken: person.sessionToken,
      repository: sampleRepository(12, "persons-own"),
    });
  });

  test("a status the provider recorded earlier never overwrites a later one", async () => {
    const { t, person } = await setUp();
    expect(await t.mutation(internal.billing.recordStatus, { account: person.accountId, status: "cardOnFile", changedAt: 200 })).toBe("recorded");
    expect(await t.mutation(internal.billing.recordStatus, { account: person.accountId, status: "none", changedAt: 100 })).toBe("stale");
    expect(await present(t.run(async (ctx) => Option.getOrThrow(Option.fromNullishOr((await present(ctx.db.get(person.accountId))).billing))))).toEqual({
      status: "cardOnFile",
      changedAt: 200,
    });
    expect(await t.mutation(internal.billing.recordStatus, { account: "not-an-account", status: "none", changedAt: 300 })).toBe("refused");
  });
});

describe("billing status reports", () => {
  test("a token the billing organization's server signed sets the status; any other token sets nothing", async () => {
    const { t, person } = await setUp();
    await requireBilling(t, true);
    const billing = await billingKey();
    const other = await billingKey();
    serveJwks(billing.jwks);
    const receive = (token: string) => t.action(internal.billing.receiveStatus, { token });

    const refused = [
      await other.sign({ claims: statusClaims({ account: person.accountId }) }),
      await billing.sign({ claims: { ...statusClaims({ account: person.accountId }), iss: "https://elsewhere.convex.site" } }),
      await billing.sign({ claims: { ...statusClaims({ account: person.accountId }), aud: "jive-organization-worker:jive-sh" } }),
      await billing.signWith({ typ: "JWT" }, statusClaims({ account: person.accountId })),
      await billing.sign({ claims: statusClaims({ account: person.accountId }, Date.now() - 600_000) }),
      await billing.sign({ claims: { ...statusClaims({ account: person.accountId }), exp: Math.floor(Date.now() / 1000) + 3600 } }),
      await billing.sign({ claims: statusClaims({ account: person.accountId, status: "comped" }) }),
      "not.a.token",
    ];
    for (const token of refused) expect(await receive(token)).toBe("refused");
    expect(await present(t.run((ctx) => ctx.db.get(person.accountId)))).not.toHaveProperty("billing");

    expect(await receive(await billing.sign({ claims: statusClaims({ account: person.accountId, changedAt: 500 }) }))).toBe("recorded");
    expect((await t.query(api.billing.mine, { sessionToken: person.sessionToken })).managed).toEqual({ status: "allowed" });
    expect(await receive(await billing.sign({ claims: statusClaims({ account: person.accountId, status: "none", changedAt: 400 }) }))).toBe("stale");

    // Without the billing organization's server, or its key set, nothing passes.
    serveJwks({ keys: [] });
    expect(await receive(await billing.sign({ claims: statusClaims({ account: person.accountId, status: "none", changedAt: 600 }) }))).toBe("refused");
  });

  test("verifyBillingStatusToken reads the claims it checked", async () => {
    const billing = await billingKey();
    const token = await billing.sign({ claims: statusClaims({ account: "account-1", status: "paymentFailed", changedAt: 7 }) });
    const plausible = await Effect.runPromise(readBillingStatusToken({ token, issuer: BILLING_SITE, now: Date.now() }));
    expect(await Effect.runPromise(verifyBillingStatusToken({ token: plausible, jwks: billing.jwks }))).toEqual({
      account: "account-1",
      status: "paymentFailed",
      changedAt: 7,
    });
    expect(siteUrlOf(BILLING_SERVER)).toEqual(Option.some(BILLING_SITE));
    expect(siteUrlOf("http://127.0.0.1:3210")).toEqual(Option.none());
  });
});

test("a billing access token names only the account, for the billing audience, and never outlives the session", async () => {
  const sealingKey = await Effect.runPromise(parseConnectionKey(Option.some(`1:${btoa(String.fromCharCode(...new Uint8Array(32).fill(9)))}`)));
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const privateKey = toBase64Url(new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey)));
  const signingKey = {
    keyId: "access-1",
    keyVersion: sealingKey.version,
    sealed: await Effect.runPromise(seal(sealingKey, JSON.stringify({ keyId: "access-1", privateKey }))),
  };
  const now = Date.now();
  const { token, expiresAt } = await Effect.runPromise(
    signBillingAccessToken({ signingKey, sealingKey, organization: "jive-sh", account: "account-1", now, sessionExpiresAt: now + 120_000 }),
  );
  const listed2 = token
    .split(".")
    .slice(0, 2)
    .map((part) => JSON.parse(new TextDecoder().decode(fromBase64Url(part))));
  const header = firstOf(listed2);
  const claims = nthOf(listed2, 1);
  expect(header).toEqual({ alg: "ES256", typ: BILLING_ACCESS_TOKEN_TYPE, kid: "access-1" });
  expect(claims).toEqual({
    iss: JIVE_TOKEN_ISSUER,
    aud: billingAccessAudience("jive-sh"),
    sub: "account-1",
    iat: Math.floor(now / 1000),
    exp: Math.floor((now + 120_000) / 1000),
  });
  expect(expiresAt).toBe(Math.floor((now + 120_000) / 1000) * 1000);
  for (const invalid of [
    { ...signingKey, keyVersion: signingKey.keyVersion + 1 },
    { ...signingKey, keyId: "another-key" },
  ]) {
    const signed = signBillingAccessToken({
      signingKey: invalid,
      sealingKey,
      organization: "jive-sh",
      account: "account-1",
      now,
      sessionExpiresAt: now + 120_000,
    });
    expect(await Effect.runPromise(Effect.result(signed))).toMatchObject({ _tag: "Failure" });
  }
  expect(
    await Effect.runPromise(
      Effect.result(signBillingAccessToken({ signingKey, sealingKey, organization: "jive-sh", account: "account-1", now, sessionExpiresAt: now })),
    ),
  ).toMatchObject({ _tag: "Failure" });
});

test("an account that created a managed organization with billing details pays for it; one an admin created, Jive pays for", async () => {
  const { t, admin, person } = await setUp();
  await requireBilling(t, true);
  await t.mutation(internal.billing.recordStatus, { account: person.accountId, status: "cardOnFile", changedAt: 1 });
  const insertManaged = (account: Fixture["person"], name: string, seed: number) =>
    t.mutation(internal.organizations.insert, {
      name,
      convexServer: { hosting: "managed", url: `https://${name}.convex.cloud`, team: 1 },
      createdByAccountId: account.accountId,
      sessionToken: account.sessionToken,
      repository: sampleRepository(seed, name),
    });
  await insertManaged(person, "persons-managed", 20);
  await insertManaged(admin, "admins-managed", 21);
  await t.mutation(internal.organizations.insert, {
    name: "persons-own",
    convexServer: { hosting: "selfHosted", url: "https://persons-own.example" },
    createdByAccountId: person.accountId,
    sessionToken: person.sessionToken,
    repository: sampleRepository(22, "persons-own"),
  });

  expect(await t.query(api.billing.payer, { sessionToken: person.sessionToken, name: "persons-managed" })).toEqual({
    kind: "account",
    username: "person",
    you: true,
  });
  expect(await t.query(api.billing.payer, { sessionToken: admin.sessionToken, name: "admins-managed" })).toEqual({ kind: "jive" });
  expect(await t.query(api.billing.payer, { sessionToken: person.sessionToken, name: "persons-own" })).toEqual({ kind: "none" });
  await expect(t.query(api.billing.payer, { sessionToken: admin.sessionToken, name: "persons-managed" })).rejects.toThrow();
});

test("a creation that claimed its project finishes for its account, whatever its billing status became since", async () => {
  const { t, person } = await setUp();
  await requireBilling(t, true);
  await t.mutation(internal.billing.recordStatus, { account: person.accountId, status: "cardOnFile", changedAt: 1 });
  const reserved = await reserveManaged(t, person, "persons-managed");
  if (reserved.status !== "pending") throw new Error("expected a pending reservation");
  expect(await t.mutation(internal.organizationCreations.claim, { id: reserved.id, sessionToken: person.sessionToken, step: "project" })).toBe(true);
  await t.mutation(internal.organizationCreations.recordProject, { id: reserved.id, project: { id: 7, slug: "persons-managed", team: 1 } });

  // The card fails mid-creation: no new creation starts, but this one finishes, so no server is left without an organization.
  await t.mutation(internal.billing.recordStatus, { account: person.accountId, status: "paymentFailed", changedAt: 2 });
  await expect(reserveManaged(t, person, "persons-other")).rejects.toThrow(MANAGED_REFUSALS.paymentFailed);
  expect(await reserveManaged(t, person, "persons-managed")).toMatchObject({ status: "pending" });
  expect(await t.mutation(internal.organizationCreations.claim, { id: reserved.id, sessionToken: person.sessionToken, step: "deployment" })).toBe(true);
  await t.mutation(internal.organizations.insert, {
    name: "persons-managed",
    convexServer: { hosting: "managed", url: "https://persons-managed.convex.cloud", team: 1 },
    createdByAccountId: person.accountId,
    sessionToken: person.sessionToken,
    repository: sampleRepository(1, "persons-managed"),
  });
  expect(await t.query(api.billing.payer, { sessionToken: person.sessionToken, name: "persons-managed" })).toEqual({
    kind: "account",
    username: "person",
    you: true,
  });
});

test("two statuses recorded at the same moment keep the first; the same one again is recorded", async () => {
  const { t, person } = await setUp();
  expect(await t.mutation(internal.billing.recordStatus, { account: person.accountId, status: "cardOnFile", changedAt: 5 })).toBe("recorded");
  expect(await t.mutation(internal.billing.recordStatus, { account: person.accountId, status: "none", changedAt: 5 })).toBe("stale");
  expect(await t.mutation(internal.billing.recordStatus, { account: person.accountId, status: "cardOnFile", changedAt: 5 })).toBe("recorded");
});

test("a post that can't be a billing status token is refused without fetching any key", async () => {
  const { t, person } = await setUp();
  let fetches = 0;
  restoreFetch = answerRequests(() => {
    fetches += 1;
    return Response.json({ keys: [] });
  });
  const billing = await billingKey();
  expect(await t.action(internal.billing.receiveStatus, { token: "junk" })).toBe("refused");
  expect(
    await t.action(internal.billing.receiveStatus, {
      token: await billing.sign({ claims: { ...statusClaims({ account: person.accountId }), iss: "https://elsewhere.convex.site" } }),
    }),
  ).toBe("refused");
  expect(fetches).toBe(0);
});
