import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { convexTest } from "convex-test";
import { componentsGeneric, makeFunctionReference } from "convex/server";
import type { FunctionReference } from "convex/server";
import { v } from "convex/values";
import { Schema } from "effect";
import { api, internal } from "../convex/_generated/api";
import { JIVE_TOKEN_ISSUER } from "../convex/model/es256Jwt";
import schema from "../convex/schema";
import accountKeysSchema from "../convex/components/accountKeys/schema";
import { mutation, query } from "../convex/components/accountKeys/_generated/server";
import { workerRequestMessage } from "../convex/model/workerGrants";
import { fromBase64Url, sha256Hex, toBase64Url } from "../convex/model/tokens";
import { workerSigningFixture } from "./worker-signing-fixture";

/**
 * Jive's one access token key, on convex-test: made once however many first requests race, never a worker key, and
 * worker grants and the worker key's place in the JWKS stay as they were.
 */

const accessToken = makeFunctionReference<"action">("organizations:accessToken");
const workerToken = makeFunctionReference<"action">("organizations:workerToken");
const fixtureModule = {
  withdrawAccessKey: mutation({
    args: {},
    handler: async (ctx) => {
      const key = await ctx.db.query("accessTokenSigningKeys").unique();
      if (!key) throw new Error("No fixture signing key");
      await ctx.db.delete(key._id);
    },
  }),
  seedWorkerKey: mutation({ args: { value: v.any() }, handler: (ctx, { value }) => ctx.db.insert("workerSigningKeys", value) }),
  counts: query({
    args: {},
    handler: async (ctx) => ({
      workerSigningKeys: (await ctx.db.query("workerSigningKeys").collect()).length,
      accessTokenSigningKeys: (await ctx.db.query("accessTokenSigningKeys").collect()).length,
    }),
  }),
};
const fixture = (name: keyof typeof fixtureModule) => componentsGeneric().accountKeys.fixture![name] as unknown as FunctionReference<"mutation" | "query", "internal">;
const headerOf = (token: string) => JSON.parse(new TextDecoder().decode(fromBase64Url(token.split(".")[0]!)));

function issuer() {
  const t = convexTest(schema, {
    "../convex/_generated/api.js": () => import("../convex/_generated/api.js"),
    "../convex/organizations.ts": () => import("../convex/organizations"),
    "../convex/organizationMemberships.ts": () => import("../convex/organizationMemberships"),
    "../convex/sessions.ts": () => import("../convex/sessions"),
    "../convex/http.ts": () => import("../convex/http"),
  });
  t.registerComponent("accountKeys", accountKeysSchema, {
    "../convex/components/accountKeys/_generated/server.ts": () => import("../convex/components/accountKeys/_generated/server"),
    "../convex/components/accountKeys/_generated/api.ts": () => import("../convex/components/accountKeys/_generated/api"),
    "../convex/components/accountKeys/workerSigningKeys.ts": () => import("../convex/components/accountKeys/workerSigningKeys"),
    "../convex/components/accountKeys/accessTokenSigningKey.ts": () => import("../convex/components/accountKeys/accessTokenSigningKey"),
    "../convex/components/accountKeys/fixture.ts": async () => fixtureModule,
  });
  return t;
}

test("the first access tokens make one key, apart from worker keys, and worker grants and their JWKS stay as they were", async () => {
  const t = issuer();
  const sealing = { version: 1, key: crypto.getRandomValues(new Uint8Array(32)) };
  const previous = process.env["CONNECTION_KEY"];
  const previousTeam = process.env.CONVEX_TEAM_ID;
  process.env.CONVEX_TEAM_ID = "1";
  process.env["CONNECTION_KEY"] = "1:" + btoa(String.fromCharCode(...sealing.key));
  try {
    const machine = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const machinePublicKey = toBase64Url(new Uint8Array(await crypto.subtle.exportKey("raw", machine.publicKey)));
    const tokenHash = await sha256Hex("owner-session");
    const now = Date.now();
    const setup = await t.run(async (ctx) => {
      const accountId = await ctx.db.insert("accounts", { username: "owner", webAuthnUserId: "owner", createdAt: now });
      const deviceId = await ctx.db.insert("linkedDevices", { accountId, kind: "computer", nickname: "fixture", publicKey: machinePublicKey, trusted: false, firstSeenAt: now });
      await ctx.db.insert("sessions", { accountId, deviceId, tokenHash, origin: "signInRequest", createdAt: now, expiresAt: now + 180_000 });
      const organizationId = await ctx.db.insert("organizations", { name: "jive-sh", convexServer: { hosting: "managed", team: 1, url: "https://fixture.convex.cloud" } });
      await ctx.db.insert("organizationMemberships", { organizationId, accountId, role: "owner" });
      return { organizationId, deviceId };
    });
    const counts = () => t.run((ctx) => ctx.runQuery(fixture("counts") as FunctionReference<"query", "internal">, {})) as Promise<{ workerSigningKeys: number; accessTokenSigningKeys: number }>;
    const jwks = async () => (await (await t.fetch("/.well-known/jwks.json")).json()) as { keys: Array<{ kid: string }> };
    const signedWorkerRequest = async () => {
      const signedAt = Date.now();
      const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, machine.privateKey, new TextEncoder().encode(
        workerRequestMessage({ organization: "jive-sh", purpose: "work", signedAt, sessionHash: tokenHash }),
      ));
      return { organization: "jive-sh", purpose: "work", signedAt, sessionToken: "owner-session", signature: toBase64Url(new Uint8Array(signature)) };
    };

    expect(await jwks()).toEqual({ keys: [] });
    const first = await Promise.all([1, 2, 3].map(() => t.action(accessToken, { sessionToken: "owner-session", organization: "jive-sh" })));
    const kids = new Set(first.map(({ token }) => headerOf(token).kid));
    expect(kids.size).toBe(1);
    expect(await counts()).toEqual({ workerSigningKeys: 0, accessTokenSigningKeys: 1 });
    const accessKid = [...kids][0]!;
    expect((await jwks()).keys.map(({ kid }) => kid)).toEqual([accessKid]);
    const claims = (token: string) => JSON.parse(new TextDecoder().decode(fromBase64Url(token.split(".")[1]!)));
    expect(claims(first[0]!.token)).not.toHaveProperty("devicePublicKey");
    expect(typeof claims(first[0]!.token).membershipCheck).toBe("string");
    const deviceArgs = { sessionToken: "owner-session", organization: "jive-sh", deviceBound: true };
    const bound = await t.action(accessToken, deviceArgs);
    expect(claims(bound.token)).not.toHaveProperty("membershipCheck");
    expect(bound.workerDeployment).toBe("https://fixture.convex.cloud");
    expect(claims(bound.token)).toMatchObject({
      device: setup.deviceId, deviceName: "fixture", devicePublicKey: machinePublicKey, deviceExpiresAt: bound.expiresAt,
    });
    expect(bound.expiresAt).toBeLessThanOrEqual(now + 180_000);

    // No worker key: worker grants are refused as before, and asking for access tokens made none.
    await expect(t.action(workerToken, await signedWorkerRequest())).rejects.toThrow("Worker grant is unavailable.");
    expect(await counts()).toEqual({ workerSigningKeys: 0, accessTokenSigningKeys: 1 });

    // With jive-sh's worker key, the JWKS serves it first as before, worker grants use it, and access tokens don't.
    const workerKey = await workerSigningFixture("jive-sh", sealing);
    await t.run(async (ctx) => { await ctx.runMutation(fixture("seedWorkerKey") as FunctionReference<"mutation", "internal">, { value: { ...workerKey, organizationId: setup.organizationId } }); });
    expect((await jwks()).keys).toEqual([workerKey.publicKey, expect.objectContaining({ kid: accessKid })]);
    expect(headerOf((await t.action(workerToken, await signedWorkerRequest())).token).kid).toBe(workerKey.keyId);
    expect(headerOf((await t.action(accessToken, { sessionToken: "owner-session", organization: "jive-sh" })).token).kid).toBe(accessKid);
    expect(await counts()).toEqual({ workerSigningKeys: 1, accessTokenSigningKeys: 1 });
    await t.run(ctx => ctx.db.patch(setup.deviceId, { signedOutAt: Date.now() }));
    await expect(t.action(accessToken, deviceArgs)).rejects.toThrow("no active linked computer key");
  } finally {
    if (previousTeam === undefined) delete process.env.CONVEX_TEAM_ID;
    else process.env.CONVEX_TEAM_ID = previousTeam;
    if (previous === undefined) delete process.env["CONNECTION_KEY"];
    else process.env["CONNECTION_KEY"] = previous;
  }
});

const managed = { hosting: "managed", team: 7, url: "https://studio.convex.cloud" } as const;
const organization = "studio";
const decodeClaims = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({
  iss: Schema.Literal(JIVE_TOKEN_ISSUER), aud: Schema.Literal("jive-organization-access:studio"),
  iat: Schema.Int, exp: Schema.Int, sub: Schema.String, role: Schema.Literals(["member", "owner"]),
  organization: Schema.Literal(organization), organizationId: Schema.String, deployment: Schema.String,
  membershipCheck: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{43}$/)), membershipExpiresAt: Schema.Int,
})), { onExcessProperty: "error" });

async function managedIssuer() {
  process.env.CONVEX_TEAM_ID = String(managed.team);
  process.env.CONNECTION_KEY = "1:" + btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));
  const t = issuer();
  const sessionToken = crypto.randomUUID();
  const otherToken = crypto.randomUUID();
  const createdAt = Date.now();
  const expiresAt = createdAt + 3_600_000;
  const ids = await t.run(async ({ db }) => {
    const account = await db.insert("accounts", { username: "alice", webAuthnUserId: "alice", createdAt });
    const other = await db.insert("accounts", { username: "bob", webAuthnUserId: "bob", createdAt });
    const login = { accountId: account, origin: "browser" as const, createdAt, expiresAt };
    const session = await db.insert("sessions", { ...login, tokenHash: await sha256Hex(sessionToken) });
    await db.insert("sessions", { ...login, tokenHash: await sha256Hex(otherToken) });
    const organizationId = await db.insert("organizations", { name: organization, ownerAccountId: account, convexServer: managed });
    const membership = await db.insert("organizationMemberships", { accountId: account, organizationId, role: "owner" });
    await db.insert("organizationMemberships", { accountId: other, organizationId, role: "owner" });
    return { account, other, session, organizationId, membership };
  });
  const issue = async (token = sessionToken, deployment: string = managed.url) => {
    const result = await t.action(api.organizations.accessToken, { sessionToken: token, organization });
    expect(Object.keys(result).sort()).toEqual(["expiresAt", "token"]);
    const payload = new TextDecoder().decode(fromBase64Url(result.token.split(".")[1]!));
    const decoded = decodeClaims(payload);
    if (decoded._tag === "None") throw new Error("Unexpected managed person claims");
    const claims = decoded.value;
    expect(claims.sub).toBe(ids.account);
    expect(claims.organizationId).toBe(ids.organizationId);
    expect(claims.deployment).toBe(deployment);
    expect(claims.membershipExpiresAt).toBe(result.expiresAt);
    expect(claims.exp * 1000).toBe(result.expiresAt);
    expect(claims.exp - claims.iat).toBeLessThanOrEqual(600);
    for (const hidden of [token, await sha256Hex(token), ids.session, ids.membership, process.env.CONNECTION_KEY!]) {
      expect(payload.includes(hidden)).toBe(false);
    }
    return {
      organization: claims.organization, organizationId: claims.organizationId, deployment: claims.deployment,
      account: claims.sub, role: claims.role, expiresAt: claims.membershipExpiresAt, membershipCheck: claims.membershipCheck,
    };
  };
  const signed = await issue();
  const check = () => t.mutation(api.organizations.currentMember, { ...signed, nonce: crypto.randomUUID() });
  return { t, issue, check, signed, sessionToken, otherToken, expiresAt, ...ids };
}

describe("live membership of a managed organization access token", () => {
  const environment = {
    CONNECTION_KEY: process.env.CONNECTION_KEY, CONVEX_TEAM_ID: process.env.CONVEX_TEAM_ID,
    CONVEX_CLOUD_URL: process.env.CONVEX_CLOUD_URL,
  };
  afterEach(() => {
    setSystemTime();
    for (const [name, value] of Object.entries(environment)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  test("one winner per nonce per issuance, fresh checks without renewing the login or returning private state", async () => {
    const { t, signed, issue, session, expiresAt } = await managedIssuer();
    const { membershipCheck, ...identity } = signed;
    const nonce = crypto.randomUUID();
    const verify = () => t.mutation(api.organizations.currentMember, { ...signed, nonce });
    const race = await Promise.all([verify(), verify()]);
    expect(race.filter(Boolean)).toEqual([{ ...identity, nonce }]);
    expect(await verify()).toBeNull();
    const next = crypto.randomUUID();
    expect(await t.mutation(api.organizations.currentMember, { ...signed, nonce: next })).toEqual({ ...identity, nonce: next });
    const second = await issue();
    expect(second.membershipCheck === membershipCheck).toBe(false);
    expect((await t.mutation(api.organizations.currentMember, { ...second, nonce }))?.nonce).toBe(nonce);
    expect((await t.run(({ db }) => db.get(session)))?.expiresAt).toBe(expiresAt);
    const rows = await t.run(({ db }) => db.query("organizationAccessChecks").collect());
    expect(rows).toHaveLength(2);
    expect(JSON.stringify(rows).includes(membershipCheck)).toBe(false);
    const digest = await sha256Hex(membershipCheck);
    expect(rows.some((row) => row.checkHash === digest)).toBe(true);
  });

  test("no claim can be substituted, even with the ID of another current owner", async () => {
    const { t, signed, other, sessionToken } = await managedIssuer();
    const request = { ...signed, nonce: crypto.randomUUID() };
    for (const change of [
      { membershipCheck: "A".repeat(43) }, { membershipCheck: "" }, { membershipCheck: sessionToken },
      { account: other }, { organization: "other" }, { organizationId: "other" }, { role: "member" as const },
      { deployment: "https://other.convex.cloud" }, { expiresAt: signed.expiresAt + 1000 },
      { expiresAt: signed.expiresAt - 1000 }, { nonce: "" }, { nonce: request.nonce.toUpperCase() + "!" },
    ]) {
      expect(await t.mutation(api.organizations.currentMember, { ...request, ...change })).toBeNull();
    }
    expect(await t.run(({ db }) => db.query("organizationAccessNonces").collect())).toEqual([]);
    expect((await t.mutation(api.organizations.currentMember, request))?.account).toBe(signed.account);
  });

  test("sign-out ends only the original reference even with a second login for that account", async () => {
    const { t, issue, check, sessionToken, otherToken } = await managedIssuer();
    const otherLogin = await issue(otherToken);
    expect((await check())?.role).toBe("owner");
    await t.mutation(api.sessions.signOut, { sessionToken });
    expect(await check()).toBeNull();
    expect((await t.mutation(api.organizations.currentMember, { ...otherLogin, nonce: crypto.randomUUID() }))?.role).toBe("owner");
  });

  test("a role change during signing prevents registration, and a duplicate cannot reset the nonce history", async () => {
    const { t, signed, membership } = await managedIssuer();
    const row = await t.run(({ db }) => db.query("organizationAccessChecks").unique());
    if (!row) throw new Error("Missing issuance");
    const { _id, _creationTime, ...record } = row;
    const request = { ...signed, nonce: crypto.randomUUID() };
    expect((await t.mutation(api.organizations.currentMember, request))?.nonce).toBe(request.nonce);
    expect(await t.mutation(internal.organizations.recordAccess, record)).toBe(false);
    expect(await t.mutation(api.organizations.currentMember, request)).toBeNull();
    await t.run(({ db }) => db.patch(membership, { role: "member" }));
    expect(await t.mutation(internal.organizations.recordAccess, {
      ...record, checkHash: await sha256Hex(crypto.randomUUID()),
    })).toBe(false);
    expect(await t.run(({ db }) => db.query("organizationAccessChecks").collect().then((rows) => rows.length))).toBe(1);
  });

  test("demotion and removal invalidate a signed identity even after rejoining under the same role", async () => {
    const { t, issue, check, account, organizationId } = await managedIssuer();
    const set = (role: "member" | "owner" | null) =>
      t.mutation(internal.organizationMemberships.set, { organizationId, accountId: account, role });
    await set("member");
    expect(await check()).toBeNull();
    const member = await issue();
    expect((await t.mutation(api.organizations.currentMember, { ...member, nonce: crypto.randomUUID() }))?.role).toBe("member");
    await set(null);
    expect(await t.mutation(api.organizations.currentMember, { ...member, nonce: crypto.randomUUID() })).toBeNull();
    await set("owner");
    expect(await check()).toBeNull();
    const rejoined = await issue();
    expect((await t.mutation(api.organizations.currentMember, { ...rejoined, nonce: crypto.randomUUID() }))?.role).toBe("owner");
  });

  test("the expiry is final even after renewal, and cleanup cannot remove live replay protection", async () => {
    const { t, signed, check, sessionToken } = await managedIssuer();
    const issued = await t.run(({ db }) => db.query("organizationAccessChecks").unique());
    if (!issued) throw new Error("Missing issuance");
    const expire = () => t.mutation(internal.organizations.expireAccess, { accessId: issued._id });
    const state = () => t.run(async ({ db }) => ({
      issued: (await db.query("organizationAccessChecks").collect()).length,
      nonces: (await db.query("organizationAccessNonces").collect()).length,
    }));
    await t.mutation(api.sessions.renew, { sessionToken });
    setSystemTime(signed.expiresAt - 10_000);
    expect((await check())?.expiresAt).toBe(signed.expiresAt);
    await expire();
    expect(await state()).toEqual({ issued: 1, nonces: 1 });
    setSystemTime(signed.expiresAt);
    expect(await check()).toBeNull();
    await expire();
    expect(await state()).toEqual({ issued: 0, nonces: 0 });
    expect(await check()).toBeNull();
  });

  test("a changed session, account or signing key cannot stand in for the original", async () => {
    const { t, issue, check, session, account, other, sessionToken, expiresAt } = await managedIssuer();
    for (const change of [
      { accountId: other }, { tokenHash: "changed" }, { expiresAt: Date.now() - 1 }, { expiresAt: Date.now() + 60_000 },
    ]) {
      await t.run(({ db }) => db.patch(session, change));
      expect(await check()).toBeNull();
      await t.run(async ({ db }) => db.patch(session, { accountId: account, tokenHash: await sha256Hex(sessionToken), expiresAt }));
    }
    expect((await check())?.account).toBe(account);
    await t.run((ctx) => ctx.runMutation(fixture("withdrawAccessKey") as FunctionReference<"mutation", "internal">, {}));
    expect(await check()).toBeNull();
    const replacement = await issue();
    const current = () => t.mutation(api.organizations.currentMember, { ...replacement, nonce: crypto.randomUUID() });
    expect(await check()).toBeNull();
    expect((await current())?.account).toBe(account);
    await t.run(({ db }) => db.delete(account));
    expect(await current()).toBeNull();
  });

  test("a replacement deployment or a new organization with the same name cannot take over an issuance", async () => {
    const { t, issue, check, membership, organizationId, sessionToken } = await managedIssuer();
    const moved = { ...managed, url: "https://other.convex.cloud" };
    await t.run(({ db }) => db.patch(organizationId, { convexServer: moved }));
    expect(await check()).toBeNull();
    const fresh = await issue(sessionToken, moved.url);
    expect((await t.mutation(api.organizations.currentMember, { ...fresh, nonce: crypto.randomUUID() }))?.deployment).toBe(moved.url);
    for (const server of [
      { ...managed, team: managed.team + 1 },
      { hosting: "selfHosted" as const, url: managed.url }, { ...managed, url: managed.url + "/path" }, undefined,
    ]) {
      await t.run(({ db }) => db.patch(organizationId, { convexServer: server }));
      expect(await check()).toBeNull();
      const legacy = await t.action(api.organizations.accessToken, { sessionToken, organization });
      expect(new TextDecoder().decode(fromBase64Url(legacy.token.split(".")[1]!)).includes("membershipCheck")).toBe(false);
    }
    await t.run(({ db }) => db.patch(organizationId, { convexServer: managed }));
    expect((await check())?.organizationId).toBe(organizationId);
    await t.run(async ({ db }) => {
      await db.patch(organizationId, { name: "renamed" });
      const replacement = await db.insert("organizations", { name: organization, convexServer: managed });
      await db.patch(membership, { organizationId: replacement });
    });
    expect(await check()).toBeNull();
  });

  test("unconfigured or foreign teams and core's own URL allow no membership check", async () => {
    const { t, check, sessionToken } = await managedIssuer();
    const legacyOnly = async () => {
      expect(await check()).toBeNull();
      const legacy = await t.action(api.organizations.accessToken, { sessionToken, organization });
      expect(new TextDecoder().decode(fromBase64Url(legacy.token.split(".")[1]!)).includes("membershipCheck")).toBe(false);
    };
    delete process.env.CONVEX_TEAM_ID;
    await legacyOnly();
    process.env.CONVEX_TEAM_ID = String(managed.team + 1);
    await legacyOnly();
    process.env.CONVEX_TEAM_ID = String(managed.team);
    process.env.CONVEX_CLOUD_URL = managed.url;
    await legacyOnly();
  });
});
