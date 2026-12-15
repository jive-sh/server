import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { ConvexHttpClient } from "convex/browser";
import { Effect } from "effect";
import { api } from "../convex/_generated/api";
import { NOT_A_MEMBER } from "../convex/model/organizationMembership";
import { organizationAccessAudience, ORGANIZATION_ACCESS_TOKEN_TYPE, signOrganizationAccessToken } from "../convex/model/organizationAccessToken";
import { parseConnectionKey } from "../convex/model/sealing";
import { NOT_SIGNED_IN } from "../convex/model/sessions";
import { fromBase64Url, sha256Hex } from "../convex/model/tokens";
import { JIVE_TOKEN_ISSUER } from "../convex/model/es256Jwt";
import { signWorkerToken } from "../convex/model/workerSigningKey";
import { LOCAL_ENV, SERVER_DIR, TEST_CONNECTION_KEY, TIMEOUT, convex, generateGithubActionsJwks, initLocalDeployment, localDeploymentUrl, localSiteUrl, startDevServer, type DevServer } from "./support/localBackend";
import { workerSigningFixture } from "./worker-signing-fixture";

/**
 * `organizations:accessToken` and the JWKS an organization's own server trusts, inside Convex's runtime, with a second
 * local backend (`support/organizationServer/`) standing in for the organization's server: its `customJwt` provider
 * verifies the tokens exactly as the organization's `auth.config.ts` will, against this server's JWKS route. Tokens
 * come from Jive's one access token key, made by the first request, and no worker key is ever written.
 */

const ORGANIZATION_SERVER_DIR = resolve(import.meta.dir, "support/organizationServer");
/** Where this test writes the rows it hands `convex import`; gitignored and deleted afterwards. */
const IMPORT_DIR = resolve(SERVER_DIR, ".test-home", `organization-access-${crypto.randomUUID()}`);

let jive: DevServer | undefined;
let organizationServer: DevServer | undefined;
let client: ConvexHttpClient;
const run = crypto.randomUUID().slice(0, 8);
const organizationName = `jive-test-access-${run}`;
const team = 9733;
let people: Record<"owner" | "member" | "outsider", { readonly sessionToken: string; readonly accountId: string }>;
let organizationId: string;

async function importRows(input: { readonly table: string; readonly rows: ReadonlyArray<unknown> }) {
  const file = resolve(IMPORT_DIR, `${input.table}-${crypto.randomUUID()}.jsonl`);
  writeFileSync(file, input.rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
  await convex(["import", "--table", input.table, "--append", "--yes", file]);
}

const inlineQuery = async (body: string) => JSON.parse(await convex(["run", "--inline-query", body])) as string;

async function seedAccount(name: string) {
  const username = `access-${run}-${name}`;
  const sessionToken = `jive_session_${crypto.randomUUID()}`;
  const createdAt = Date.now();
  await importRows({ table: "accounts", rows: [{ username, webAuthnUserId: username, createdAt }] });
  const accountId = await inlineQuery(`return (await ctx.db.query("accounts").withIndex("by_username", (q) => q.eq("username", "${username}")).unique())._id`);
  await importRows({ table: "sessions", rows: [{
    accountId, tokenHash: await sha256Hex(sessionToken), origin: "browser", createdAt, expiresAt: createdAt + 3_600_000,
  }] });
  return { accountId, sessionToken };
}

async function setRole(input: { readonly accountId: string; readonly role: "owner" | "member" | null }) {
  await convex(["run", "organizationMemberships:set", JSON.stringify({ organizationId, ...input })]);
}

/** Runs a Convex CLI in the organization server's folder, which has its own anonymous local backend. */
async function organizationConvex(args: ReadonlyArray<string>) {
  const child = Bun.spawn(["bunx", "convex", ...args], { cwd: ORGANIZATION_SERVER_DIR, env: LOCAL_ENV, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect(exitCode, `organization server convex ${args[0]}: ${stderr}`).toBe(0);
  return stdout;
}

const jwksUrl = () => `${localSiteUrl()}/.well-known/jwks.json`;

/** How many worker keys the key store holds: this test's requests must never write one. */
const workerKeyCount = async () => Number(await convex(["run", "--component", "accountKeys", "--inline-query", `return (await ctx.db.query("workerSigningKeys").collect()).length`]));

/** Pushes the organization's server trusting tokens of `audience` from `jwks`, and keeps it up. */
async function startOrganizationServer(input: { readonly audience: string; readonly jwks: string }): Promise<DevServer> {
  await organizationServer?.stop();
  await organizationConvex(["init"]);
  localDeploymentUrl(ORGANIZATION_SERVER_DIR);
  for (const [name, value] of Object.entries({ JIVE_TOKEN_ISSUER, ACCEPTED_AUDIENCE: input.audience, JIVE_JWKS_URL: input.jwks })) {
    await organizationConvex(["env", "set", name, value]);
  }
  const server = await startDevServer(ORGANIZATION_SERVER_DIR);
  // Ports 3250 and 3251 belong to another service on this machine.
  expect(new URL(server.url).port).not.toBe("3250");
  expect(server.url).not.toBe(jive?.url);
  return server;
}

/** What the organization's server sees for a call made with `token`: the identity, or the refusal's text. */
async function seenByOrganizationServer(token: string): Promise<{ readonly identity: Record<string, unknown> | null } | { readonly refused: string }> {
  const organizationClient = new ConvexHttpClient(organizationServer!.url);
  organizationClient.setAuth(token);
  try {
    return { identity: await organizationClient.query("identity:whoami" as never, {} as never) };
  } catch (cause) {
    return { refused: String(cause) };
  }
}

const claimsOf = (token: string) => JSON.parse(new TextDecoder().decode(fromBase64Url(token.split(".")[1]!)));
const headerOf = (token: string) => JSON.parse(new TextDecoder().decode(fromBase64Url(token.split(".")[0]!)));

beforeAll(async () => {
  mkdirSync(IMPORT_DIR, { recursive: true });
  await initLocalDeployment({
    GITHUB_ACTIONS_JWKS: (await generateGithubActionsJwks()).jwks, WEBSITE_DOMAIN: "jive.sh", CONNECTION_KEY: TEST_CONNECTION_KEY,
    // The deployment name is a signed value only. Disable snapshot readers on this shared anonymous test backend.
    CONVEX_TEAM_ACCESS_TOKEN: "", CONVEX_TEAM_ID: String(team),
  });
  jive = await startDevServer();
  client = new ConvexHttpClient(jive.url);
  people = { owner: await seedAccount("owner"), member: await seedAccount("member"), outsider: await seedAccount("outsider") };
  await importRows({ table: "organizations", rows: [{ name: organizationName, seeded: true }] });
  organizationId = await inlineQuery(`return (await ctx.db.query("organizations").withIndex("by_name", (q) => q.eq("name", "${organizationName}")).unique())._id`);
  await setRole({ accountId: people.owner.accountId, role: "owner" });
  await setRole({ accountId: people.member.accountId, role: "member" });
  organizationServer = await startOrganizationServer({ audience: organizationAccessAudience(organizationName), jwks: jwksUrl() });
}, TIMEOUT * 2);

afterAll(async () => {
  await organizationServer?.stop();
  await jive?.stop();
  rmSync(IMPORT_DIR, { recursive: true, force: true });
});

const accessToken = (sessionToken: string, organization = organizationName) =>
  client.action(api.organizations.accessToken, { sessionToken, organization });

describe("organization access tokens", () => {
  test("first requests at once share one key, which the JWKS route serves, and write no worker key", async () => {
    const first = await Promise.all([people.owner, people.member, people.member].map(({ sessionToken }) => accessToken(sessionToken)));
    const kids = new Set(first.map(({ token }) => headerOf(token).kid));
    expect(kids.size).toBe(1);
    const { keys } = await (await fetch(jwksUrl())).json() as { keys: Array<{ kid: string }> };
    expect(keys.filter(({ kid }) => kids.has(kid))).toHaveLength(1);
    const keyCount = await convex(["run", "--component", "accountKeys", "--inline-query", 'return (await ctx.db.query("accessTokenSigningKeys").collect()).length']);
    expect(Number(keyCount)).toBe(1);
    for (const { token } of first) {
      expect(await seenByOrganizationServer(token)).toEqual({
        identity: expect.objectContaining({ organization: organizationName, subject: claimsOf(token).sub }),
      });
    }
    expect(await workerKeyCount()).toBe(0);
  }, TIMEOUT);

  test("a member gets a ten-minute token naming their account, the organization and their role", async () => {
    const before = Date.now();
    const { token, expiresAt } = await accessToken(people.member.sessionToken);
    expect(headerOf(token)).toEqual({ alg: "ES256", typ: ORGANIZATION_ACCESS_TOKEN_TYPE, kid: expect.any(String) });
    const claims = claimsOf(token);
    expect(claims).toEqual({
      iss: JIVE_TOKEN_ISSUER, aud: organizationAccessAudience(organizationName), sub: people.member.accountId,
      iat: claims.iat, exp: claims.iat + 600, organization: organizationName, role: "member",
    });
    expect(claims.iat * 1000).toBeGreaterThanOrEqual(before - 1000);
    expect(expiresAt).toBe(claims.exp * 1000);
    expect(claimsOf((await accessToken(people.owner.sessionToken)).token)).toMatchObject({ sub: people.owner.accountId, role: "owner" });
  }, TIMEOUT);

  test("the organization's server reads the account, organization and role from the token", async () => {
    const { token } = await accessToken(people.member.sessionToken);
    const seen = await seenByOrganizationServer(token);
    expect(seen).toEqual({ identity: expect.objectContaining({
      issuer: JIVE_TOKEN_ISSUER, subject: people.member.accountId, tokenIdentifier: `${JIVE_TOKEN_ISSUER}|${people.member.accountId}`,
      organization: organizationName, role: "member",
    }) });
  }, TIMEOUT);

  test("the role is read when the token is signed: a promotion shows in the next token, a removal refuses", async () => {
    await setRole({ accountId: people.member.accountId, role: "owner" });
    try {
      expect(claimsOf((await accessToken(people.member.sessionToken)).token).role).toBe("owner");
    } finally {
      await setRole({ accountId: people.member.accountId, role: "member" });
    }
    expect(claimsOf((await accessToken(people.member.sessionToken)).token).role).toBe("member");
    await setRole({ accountId: people.member.accountId, role: null });
    try {
      await expect(accessToken(people.member.sessionToken)).rejects.toThrow(NOT_A_MEMBER);
    } finally {
      await setRole({ accountId: people.member.accountId, role: "member" });
    }
  }, TIMEOUT);

  test("a non-member is refused, as for an organization that doesn't exist", async () => {
    await expect(accessToken(people.outsider.sessionToken)).rejects.toThrow(NOT_A_MEMBER);
    await expect(accessToken(people.outsider.sessionToken, `jive-test-nobody-${run}`)).rejects.toThrow(NOT_A_MEMBER);
  }, TIMEOUT);

  test("only a live session gets a token: unknown, signed out and expired sessions are refused", async () => {
    await expect(accessToken("jive_session_unknown")).rejects.toThrow(NOT_SIGNED_IN);
    const signingOut = await seedAccount("signing-out");
    await setRole({ accountId: signingOut.accountId, role: "member" });
    expect((await accessToken(signingOut.sessionToken)).token).toBeString();
    await client.mutation(api.sessions.signOut, { sessionToken: signingOut.sessionToken });
    await expect(accessToken(signingOut.sessionToken)).rejects.toThrow(NOT_SIGNED_IN);
    const ending = { token: `jive_session_ending_${run}`, accountId: people.member.accountId };
    await importRows({ table: "sessions", rows: [
      { accountId: ending.accountId, tokenHash: await sha256Hex(ending.token), origin: "browser", createdAt: Date.now() - 1000, expiresAt: Date.now() + 120_000 },
      { accountId: ending.accountId, tokenHash: await sha256Hex(`${ending.token}_past`), origin: "browser", createdAt: Date.now() - 2000, expiresAt: Date.now() - 1000 },
    ] });
    const { expiresAt } = await accessToken(ending.token);
    expect(expiresAt).toBeLessThanOrEqual(Date.now() + 120_000);
    await expect(accessToken(`${ending.token}_past`)).rejects.toThrow(NOT_SIGNED_IN);
  }, TIMEOUT);

  test("the organization's server refuses a token signed with Jive's key once it has run out", async () => {
    const live = await accessToken(people.member.sessionToken);
    const expectedIdentity = { identity: expect.objectContaining({ subject: people.member.accountId, organization: organizationName, role: "member" }) };
    expect(await seenByOrganizationServer(live.token)).toEqual(expectedIdentity);
    const signingKey = JSON.parse(await convex(["run", "--component", "accountKeys", "accessTokenSigningKey:active", "{}"]));
    const expired = await Effect.runPromise(signOrganizationAccessToken({
      signingKey, sealingKey: await Effect.runPromise(parseConnectionKey(TEST_CONNECTION_KEY)), organization: organizationName,
      account: people.member.accountId, role: "member", now: Date.now() - 3_600_000, sessionExpiresAt: Date.now() + 60_000,
    }));
    expect(headerOf(expired.token)).toEqual(headerOf(live.token));
    expect(expired.expiresAt).toBeLessThan(Date.now());
    expect(await seenByOrganizationServer(expired.token)).toEqual({ refused: expect.stringMatching(/expir/i) });
    expect(await workerKeyCount()).toBe(0);
  }, TIMEOUT);

  test("the verified tenant identity supports a live check, then fails on replay and sign-out", async () => {
    const login = await seedAccount("managed");
    await setRole({ accountId: login.accountId, role: "member" });
    const deployment = `https://${organizationName}.convex.cloud`;
    const bind = (convexServer: object) =>
      convex(["run", "organizations:recordConvexServer", JSON.stringify({ organizationId, convexServer })]);
    await bind({ hosting: "managed", team, url: deployment });
    try {
      const { token, expiresAt } = await accessToken(login.sessionToken);
      const seen = await seenByOrganizationServer(token);
      if (!("identity" in seen) || !seen.identity) throw new Error("Organization did not accept the access token");
      const { issuer, subject, organization, role, membershipCheck, membershipExpiresAt } = seen.identity;
      if (typeof membershipCheck !== "string" || issuer !== JIVE_TOKEN_ISSUER || subject !== login.accountId ||
          organization !== organizationName || role !== "member" || membershipExpiresAt !== expiresAt ||
          seen.identity.organizationId !== organizationId || seen.identity.deployment !== deployment) {
        throw new Error("Organization did not receive the registered membership claims");
      }
      const member = { organization: organizationName, organizationId, account: login.accountId, role, deployment, expiresAt } as const;
      const check = (nonce: string) => client.mutation(api.organizations.currentMember, { ...member, membershipCheck, nonce });
      const nonce = crypto.randomUUID();
      expect(await check(nonce)).toEqual({ ...member, nonce });
      expect(await check(nonce)).toBeNull();
      await client.mutation(api.sessions.signOut, { sessionToken: login.sessionToken });
      expect(await check(crypto.randomUUID())).toBeNull();
    } finally {
      await bind({ hosting: "selfHosted", url: "https://fixture.invalid" });
    }
  }, TIMEOUT);

  test("where both keys are trusted, an access token and a worker token are each refused where the other is expected", async () => {
    // The production JWKS once jive-sh has a worker key: that key beside the access token key.
    const sealingKey = await Effect.runPromise(parseConnectionKey(TEST_CONNECTION_KEY));
    const workerKey = await workerSigningFixture(organizationName, sealingKey);
    const served = await (await fetch(jwksUrl())).json() as { keys: ReadonlyArray<unknown> };
    const bothKeys = `data:text/plain;charset=utf-8;base64,${Buffer.from(JSON.stringify({ keys: [workerKey.publicKey, ...served.keys] })).toString("base64")}`;
    const worker = await Effect.runPromise(signWorkerToken({
      activeKey: workerKey, sealingKey, organization: organizationName, account: people.owner.accountId,
      device: "device", deviceName: "computer", purpose: "work", now: Date.now(),
    }));
    organizationServer = await startOrganizationServer({ audience: organizationAccessAudience(organizationName), jwks: bothKeys });
    expect(await seenByOrganizationServer((await accessToken(people.member.sessionToken)).token)).toEqual({ identity: expect.objectContaining({ role: "member" }) });
    expect(await seenByOrganizationServer(worker.token)).toEqual({ refused: expect.any(String) });
    organizationServer = await startOrganizationServer({ audience: `jive-organization:${organizationName}`, jwks: bothKeys });
    expect(await seenByOrganizationServer(worker.token)).toEqual({ identity: expect.objectContaining({ subject: people.owner.accountId, purpose: "work" }) });
    expect(await seenByOrganizationServer((await accessToken(people.member.sessionToken)).token)).toEqual({ refused: expect.any(String) });
    expect(await workerKeyCount()).toBe(0);
  }, TIMEOUT * 2);
});
