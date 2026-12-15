import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { ConvexHttpClient } from "convex/browser";
import { makeFunctionReference } from "convex/server";
import { ConvexError } from "convex/values";
import { api } from "../convex/_generated/api";
import { organizationOwnedBy, registerAccount, sessionOfAccountNamed } from "./support/accounts";
import { SERVER_DIR, TEST_CONNECTION_KEY, TIMEOUT, convex, generateGithubActionsJwks, initLocalDeployment, startDevServer, type DevServer } from "./support/localBackend";
import { createSoftwarePasskey } from "./support/softwareAuthenticator";

/** Isolated import fixtures for retained account keys and organization passkeys. */
const SCRATCH_DIR = resolve(SERVER_DIR, ".test-ssh");

let devServer: DevServer | undefined;
let client: ConvexHttpClient;

beforeAll(async () => {
  await initLocalDeployment({ GITHUB_ACTIONS_JWKS: (await generateGithubActionsJwks()).jwks, WEBSITE_DOMAIN: "jive.sh", CONNECTION_KEY: TEST_CONNECTION_KEY });
  devServer = await startDevServer();
  client = new ConvexHttpClient(devServer.url);
  mkdirSync(SCRATCH_DIR, { recursive: true });
}, TIMEOUT);

afterAll(async () => {
  await devServer?.stop();
  rmSync(SCRATCH_DIR, { recursive: true, force: true });
});

const signedIn = async () => (await registerAccount(client, await createSoftwarePasskey("jive.sh"))).sessionToken;

async function refusal(call: Promise<unknown>): Promise<string> {
  const error = await call.then(() => undefined, (cause: unknown) => cause);
  expect(error).toBeInstanceOf(ConvexError);
  return String((error as ConvexError<string>).data);
}

describe("retired account SSH APIs", () => {
  const keyCount = async () => Number(await convex(["run", "--component", "accountKeys", "--inline-query",
    'return (await ctx.db.query("sshKeys").collect()).length']));

  test("neither signup nor seed creates or schedules a personal key", async () => {
    const before = await keyCount();
    const sessionToken = await signedIn();
    const webAuthnUserId = crypto.randomUUID();
    const seed = JSON.stringify({
      webAuthnUserId, credentialId: `seeded-${webAuthnUserId}`, publicKey: "fixture", passkeyCreatedAt: 1,
    });
    expect(JSON.parse(await convex(["run", "seed:accountWithPasskey", seed])).created).toBe(true);
    expect(JSON.parse(await convex(["run", "seed:accountWithPasskey", seed])).created).toBe(false);
    const scheduled = await convex(["run", "--inline-query",
      'return (await ctx.db.system.query("_scheduled_functions").collect()).filter((job) => job.name.endsWith(":ensureKey")).length']);
    expect(Number(scheduled)).toBe(0);
    expect(await keyCount()).toBe(before);
    const keychain = await client.query(api.keychain.list, { sessionToken });
    expect(keychain.passkeys).toHaveLength(1);
    expect(keychain).not.toHaveProperty("sshPublicKey");
  }, TIMEOUT);

  test("a retained key is neither accessible nor rewritten by deploy", async () => {
    const account = await registerAccount(client, await createSoftwarePasskey("jive.sh"));
    const accountId = JSON.parse(await convex(["run", "--inline-query",
      `return (await ctx.db.query("accounts").withIndex("by_username", (q) => q.eq("username", ${JSON.stringify(account.username)})).unique())._id`])) as string;
    const row = {
      accountId, publicKey: "ssh-ed25519 fixture retired-comment", sealedPrivateKey: "unused.unused",
      keyVersion: 1, createdAt: Date.now(),
    };
    const file = resolve(SCRATCH_DIR, "legacy-key.jsonl");
    writeFileSync(file, JSON.stringify(row) + "\n");
    await convex(["import", "--component", "accountKeys", "--table", "sshKeys", "--append", "--yes", file]);
    const { sessionToken } = account;
    const missing = "Could not find public function";
    await expect(client.query(makeFunctionReference<"query">("ssh:publicKey"), { sessionToken })).rejects.toThrow(missing);
    await expect(client.action(makeFunctionReference<"action">("ssh:sign"), {
      sessionToken, data: new Uint8Array([1]).buffer,
    })).rejects.toThrow(missing);
    expect(await client.query(api.keychain.list, { sessionToken })).not.toHaveProperty("sshPublicKey");
    const result = JSON.parse(await convex(["run", "afterDeploy:run", JSON.stringify({ sourceCommitSha: "fixture", environment: "latest" })]));
    expect(result).not.toHaveProperty("sshKeyCommentsRewritten");
    expect(result.invalidProvisioningRows).toBe(0);
    const unchanged = await convex(["run", "--component", "accountKeys", "--inline-query",
      `const expected = ${JSON.stringify(row)};
       const key = await ctx.db.query("sshKeys").withIndex("by_account", (q) => q.eq("accountId", expected.accountId)).unique();
       return key !== null && Object.entries(expected).every(([name, value]) => key[name] === value);`]);
    expect(JSON.parse(unchanged)).toBe(true);
  }, TIMEOUT);
});

const fromBase64 = (value: string) => Uint8Array.from(atob(value), (character) => character.charCodeAt(0));

describe("the organization's npm connection", () => {
  /** The handle of the account that owns `seed`'s organizations; a fixture name, which grants nothing. */
  const ORGANIZATION_OWNER = "organization-owner";
  const seed = async (name: string) => {
    const unique = `${name}-${crypto.randomUUID()}`;
    const repository = { repositoryId: `repo-${unique}`, repositoryOwnerId: `owner-${unique}`, owner: "jive-sh", name: unique };
    const { organizationId } = await organizationOwnedBy(ORGANIZATION_OWNER, { organizationName: unique, repository });
    return { organizationId, repositoryOwner: repository.owner, repositoryName: repository.name };
  };

  /** Stores the organization's token the way the server does, through the component; no person's session can. */
  const saveToken = (organizationId: string) =>
    convex(["run", "npmConnection:save", JSON.stringify({ organizationId, token: "npm-token-value" }), "--component", "accountKeys"]);

  /** The account `seed`'s organizations name as their owner. */
  const ownerSession = () => sessionOfAccountNamed(ORGANIZATION_OWNER);
  const NOT_THE_OWNER = "This account doesn't own this organization.";
  const passkeysOf = async (organizationId: string) => JSON.parse(await convex(["run", "--component", "accountKeys", "--inline-query",
    `return (await ctx.db.query("signingPasskeys").collect()).filter((key) => key.organizationId === "${organizationId}")`])) as Array<unknown>;

  test("another account may not create a signing passkey for an organization that has none", async () => {
    const seeded = await seed(`no-passkey-${crypto.randomUUID().slice(0, 8)}`);
    const args = { sessionToken: await signedIn(), repositoryOwner: seeded.repositoryOwner, repositoryName: seeded.repositoryName };
    expect(await refusal(client.action(api.signingPasskey.ensure, args))).toBe(NOT_THE_OWNER);
    expect(await passkeysOf(seeded.organizationId)).toEqual([]);
  }, TIMEOUT);

  test("another account may not sign with an organization's passkey, nor with one that doesn't exist", async () => {
    const seeded = await seed(`no-sign-${crypto.randomUUID().slice(0, 8)}`);
    const argsOf = (sessionToken: string) => ({ sessionToken, repositoryOwner: seeded.repositoryOwner, repositoryName: seeded.repositoryName });
    const other = await signedIn();
    expect(await refusal(client.action(api.signingPasskey.sign, { ...argsOf(other), challenge: btoa("c") }))).toBe(NOT_THE_OWNER);
    await client.action(api.signingPasskey.ensure, argsOf(await ownerSession()));
    expect(await refusal(client.action(api.signingPasskey.sign, { ...argsOf(other), challenge: btoa("c") }))).toBe(NOT_THE_OWNER);
  }, TIMEOUT);

  test("another account may not mark an organization's passkey registered, nor read its npm status", async () => {
    const seeded = await seed(`no-status-${crypto.randomUUID().slice(0, 8)}`);
    await saveToken(seeded.organizationId);
    const argsOf = (sessionToken: string) => ({ sessionToken, repositoryOwner: seeded.repositoryOwner, repositoryName: seeded.repositoryName });
    const other = await signedIn();
    expect(await refusal(client.action(api.npmSessions.markPasskeyRegistered, argsOf(other)))).toBe(NOT_THE_OWNER);
    expect(await refusal(client.query(api.npmSessions.status, argsOf(other)))).toBe(NOT_THE_OWNER);
    expect(await client.query(api.npmSessions.status, argsOf(await ownerSession()))).toEqual({ hasToken: true, passkeyRegistered: false });
  }, TIMEOUT);

  test("another account may not read an organization's npm status", async () => {
    const seeded = await seed(`status-only-${crypto.randomUUID().slice(0, 8)}`);
    await saveToken(seeded.organizationId);
    const args = { sessionToken: await signedIn(), repositoryOwner: seeded.repositoryOwner, repositoryName: seeded.repositoryName };
    expect(await refusal(client.query(api.npmSessions.status, args))).toBe(NOT_THE_OWNER);
  }, TIMEOUT);

  test("the owner of one organization is refused another's, and no account acts for an organization with no owner", async () => {
    const seeded = await seed(`two-owners-${crypto.randomUUID().slice(0, 8)}`);
    const argsOf = (sessionToken: string, repository: { repositoryOwner: string; repositoryName: string }) => ({ sessionToken, repositoryOwner: repository.repositoryOwner, repositoryName: repository.repositoryName });
    const unique = `theirs-${crypto.randomUUID()}`;
    const handle = `other-owner-${crypto.randomUUID().slice(0, 8)}`;
    const theirs = { repositoryOwner: "jive-sh", repositoryName: unique };
    await organizationOwnedBy(handle, { organizationName: unique, repository: { repositoryId: `repo-${unique}`, repositoryOwnerId: `owner-${unique}`, owner: "jive-sh", name: unique } });
    const NOT_OWNED = "This repository is not registered to an organization this account owns.";
    for (const { session, repository } of [{ session: await sessionOfAccountNamed(handle), repository: seeded }, { session: await ownerSession(), repository: theirs }]) {
      expect(await refusal(client.query(api.npmSessions.status, argsOf(session, repository)))).toBe(NOT_OWNED);
      expect(await refusal(client.action(api.npmSessions.markPasskeyRegistered, argsOf(session, repository)))).toBe(NOT_OWNED);
      expect(await refusal(client.action(api.signingPasskey.ensure, argsOf(session, repository)))).toBe(NOT_OWNED);
      expect(await refusal(client.action(api.signingPasskey.sign, { ...argsOf(session, repository), challenge: btoa("c") }))).toBe(NOT_OWNED);
    }
    expect(await client.query(api.npmSessions.status, argsOf(await sessionOfAccountNamed(handle), theirs))).toEqual({ hasToken: false, passkeyRegistered: false });

    const ownerless = `ownerless-${crypto.randomUUID()}`;
    await convex(["run", "seed:organizationWithRepository", JSON.stringify({ organizationName: ownerless, repository: { repositoryId: `repo-${ownerless}`, repositoryOwnerId: `owner-${ownerless}`, owner: "jive-sh", name: ownerless } })]);
    expect(await refusal(client.query(api.npmSessions.status, argsOf(await ownerSession(), { repositoryOwner: "jive-sh", repositoryName: ownerless })))).toBe(NOT_OWNED);
  }, TIMEOUT);

  test("the owner uses a passkey recorded under another account: the keychain belongs to the organization", async () => {
    const seeded = await seed(`others-passkey-${crypto.randomUUID().slice(0, 8)}`);
    const rows = resolve(SCRATCH_DIR, "others-passkey.jsonl");
    writeFileSync(rows, `${JSON.stringify({
      organizationId: seeded.organizationId, connector: "npm", credentialId: "others", publicKeySpki: "others",
      sealedPrivateKey: "unused.unused", keyVersion: 1, createdAt: Date.now(), createdByAccountId: "someone-else",
    })}\n`);
    await convex(["import", "--component", "accountKeys", "--table", "signingPasskeys", "--append", "--yes", rows]);
    const args = { sessionToken: await ownerSession(), repositoryOwner: seeded.repositoryOwner, repositoryName: seeded.repositoryName };
    expect(await client.action(api.signingPasskey.ensure, args)).toEqual({ credentialId: "others", publicKeySpki: "others" });
    const stored = JSON.parse(await convex(["run", "--component", "accountKeys", "--inline-query",
      `return (await ctx.db.query("orgPasskeys").collect()).filter((key) => key.organizationId === "${seeded.organizationId}").map((key) => ({ rpId: key.rpId, credentialId: key.credentialId }))`]));
    expect(stored).toEqual([{ rpId: "www.npmjs.com", credentialId: "others" }]);
  }, TIMEOUT);

  test("the component stores the token on the organization and returns it, and a person's session sees only whether there is one", async () => {
    const seeded = await seed("account-keys-token");
    const sessionToken = await ownerSession();
    const args = { sessionToken, repositoryOwner: seeded.repositoryOwner, repositoryName: seeded.repositoryName };
    const organizationId = seeded.organizationId;
    // `convex run` prints nothing when the function returns null.
    const before = await convex(["run", "npmConnection:token", JSON.stringify({ organizationId }), "--component", "accountKeys"]);
    expect(before.trim()).toBe("");
    expect(await client.query(api.npmSessions.status, args)).toEqual({ hasToken: false, passkeyRegistered: false });
    await saveToken(organizationId);
    expect(await client.query(api.npmSessions.status, args)).toEqual({ hasToken: true, passkeyRegistered: false });
    const fromComponent = JSON.parse(await convex(["run", "npmConnection:token", JSON.stringify({ organizationId }), "--component", "accountKeys"]));
    expect(fromComponent).toEqual({ token: "npm-token-value" });
  }, TIMEOUT);

  test("no person's session reads or replaces the token: npmSessions has no token or save", async () => {
    const seeded = await seed("account-keys-no-read");
    const args = { sessionToken: await signedIn(), repositoryOwner: seeded.repositoryOwner, repositoryName: seeded.repositoryName };
    await saveToken(seeded.organizationId);
    for (const { path, extra } of [{ path: "npmSessions:token", extra: {} }, { path: "npmSessions:save", extra: { token: "attacker-token" } }]) {
      const failed = await client.action(makeFunctionReference<"action">(path), { ...args, ...extra }).then(() => undefined, (cause: unknown) => String(cause));
      expect(failed).toContain("Could not find public function");
    }
    const fromComponent = JSON.parse(await convex(["run", "npmConnection:token", JSON.stringify({ organizationId: seeded.organizationId }), "--component", "accountKeys"]));
    expect(fromComponent).toEqual({ token: "npm-token-value" });
  }, TIMEOUT);

  test("the signing passkey signs a challenge, and a dead session is refused", async () => {
    const seeded = await seed("account-keys-passkey");
    const sessionToken = await ownerSession();
    const args = { sessionToken, repositoryOwner: seeded.repositoryOwner, repositoryName: seeded.repositoryName };
    const organizationId = seeded.organizationId;
    await saveToken(organizationId);
    const challenge = btoa("ceremony");
    expect(await refusal(client.action(api.signingPasskey.sign, { ...args, challenge }))).toContain("no signing passkey");

    const ensured = await client.action(api.signingPasskey.ensure, args);
    expect(await client.action(api.signingPasskey.ensure, args)).toEqual(ensured);
    const { signature } = await client.action(api.signingPasskey.sign, { ...args, challenge });
    const publicKey = await crypto.subtle.importKey("spki", fromBase64(ensured.publicKeySpki), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    const signedBytes = fromBase64(signature);
    expect(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, publicKey, signedBytes, new TextEncoder().encode("ceremony"))).toBe(true);

    const fromComponent = JSON.parse(await convex(["run", "npmConnection:sign", JSON.stringify({
      organizationId,
      challenge: { $bytes: challenge },
    }), "--component", "accountKeys"])) as { credentialId: string; signature: { $bytes: string } };
    expect(fromComponent.credentialId).toBe(ensured.credentialId);
    expect(await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      publicKey,
      fromBase64(fromComponent.signature.$bytes),
      new TextEncoder().encode("ceremony"),
    )).toBe(true);

    await client.action(api.npmSessions.markPasskeyRegistered, args);
    expect(await client.query(api.npmSessions.status, args)).toEqual({ hasToken: true, passkeyRegistered: true });

    await client.mutation(api.sessions.signOut, { sessionToken });
    expect(await refusal(client.query(api.npmSessions.status, args))).toContain("no live session");
    expect(await refusal(client.action(api.signingPasskey.sign, { ...args, challenge }))).toContain("no live session");
  }, TIMEOUT);

  test("the organization's passkey is the organization's, and another account is refused as other refusals are", async () => {
    const seeded = await seed("account-keys-passkey-owner");
    const creator = await ownerSession();
    const other = await signedIn();
    const argsOf = (sessionToken: string) => ({ sessionToken, repositoryOwner: seeded.repositoryOwner, repositoryName: seeded.repositoryName });
    const challenge = btoa("ceremony");
    const ensured = await client.action(api.signingPasskey.ensure, argsOf(creator));
    expect(await client.action(api.signingPasskey.ensure, argsOf(creator))).toEqual(ensured);
    expect((await client.action(api.signingPasskey.sign, { ...argsOf(creator), challenge })).signature).toBeString();

    expect(await refusal(client.action(api.signingPasskey.ensure, argsOf(other)))).toBe(NOT_THE_OWNER);
    expect(await refusal(client.action(api.signingPasskey.sign, { ...argsOf(other), challenge }))).toBe(NOT_THE_OWNER);

    const stored = JSON.parse(await convex(["run", "--component", "accountKeys", "--inline-query",
      `return (await ctx.db.query("orgPasskeys").collect()).filter((key) => key.organizationId === "${seeded.organizationId}").map((key) => ({ rpId: key.rpId, hasAccount: Object.hasOwn(key, "createdByAccountId") }))`]));
    expect(stored).toEqual([{ rpId: "www.npmjs.com", hasAccount: false }]);
  }, TIMEOUT);

  test("the owner uses a passkey stored before a creator was recorded, and another account is still refused", async () => {
    const seeded = await seed("account-keys-passkey-unrecorded");
    const owner = await ownerSession();
    // A passkey as 0.18.0 and earlier stored it: no creator.
    const passkeyRows = resolve(SCRATCH_DIR, "unrecorded-passkey.jsonl");
    writeFileSync(passkeyRows, `${JSON.stringify({
      organizationId: seeded.organizationId, connector: "npm", credentialId: "unrecorded-credential", publicKeySpki: "unrecorded-public-key",
      sealedPrivateKey: "unused.unused", keyVersion: 1, createdAt: Date.now(),
    })}\n`);
    await convex(["import", "--component", "accountKeys", "--table", "signingPasskeys", "--append", "--yes", passkeyRows]);

    const argsOf = (sessionToken: string) => ({ sessionToken, repositoryOwner: seeded.repositoryOwner, repositoryName: seeded.repositoryName });
    const other = await signedIn();
    expect(await refusal(client.action(api.signingPasskey.ensure, argsOf(other)))).toBe(NOT_THE_OWNER);
    expect(await client.action(api.signingPasskey.ensure, argsOf(owner))).toEqual({ credentialId: "unrecorded-credential", publicKeySpki: "unrecorded-public-key" });
    expect(await refusal(client.action(api.signingPasskey.ensure, argsOf(other)))).toBe(NOT_THE_OWNER);
    const stored = JSON.parse(await convex(["run", "--component", "accountKeys", "--inline-query",
      `return (await ctx.db.query("orgPasskeys").collect()).filter((key) => key.organizationId === "${seeded.organizationId}").map((key) => key.rpId)`]));
    expect(stored).toEqual(["www.npmjs.com"]);
  }, TIMEOUT);

  test("an unregistered repository is not a dead session", async () => {
    // Owning an organization, since an account that owns none is refused before its repository matters.
    await seed("unregistered");
    const sessionToken = await ownerSession();
    const reason = await refusal(client.query(api.npmSessions.status, {
      sessionToken,
      repositoryOwner: "nobody",
      repositoryName: "missing",
    }));
    expect(reason).not.toContain("no live session");
    expect(reason).toContain("not registered");
  }, TIMEOUT);
});
