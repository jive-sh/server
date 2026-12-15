import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { ConvexHttpClient } from "convex/browser";
import { makeFunctionReference } from "convex/server";
import { ConvexError } from "convex/values";
import { api } from "../convex/_generated/api";
import { sha256Hex } from "../convex/model/tokens";
import { organizationOwnedBy, registerAccount, sessionOfAccountNamed } from "./support/accounts";
import { SERVER_DIR, TEST_CONNECTION_KEY, TIMEOUT, convex, generateGithubActionsJwks, initLocalDeployment, startDevServer, type DevServer } from "./support/localBackend";
import { createSoftwarePasskey } from "./support/softwareAuthenticator";
import { concat, keyBlobOf, runInDirectory, sshSignedData, sshString, text, verifySshSignature } from "./support/sshSignature";

/**
 * Signing with the account's SSH key, end to end on the local backend: an account has its key from sign-up, and
 * signs what a local SSH agent would forward. A git commit signature is assembled the way `ssh-keygen -Y sign`
 * assembles one over an agent and checked by the real `ssh-keygen`; an authentication signature is checked against
 * the OpenSSH public key with Web Crypto.
 */

/** Where this test writes the files it hands ssh-keygen; gitignored and deleted afterwards. */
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

async function sign(sessionToken: string, data: Uint8Array): Promise<Uint8Array> {
  const { signature } = await client.action(api.ssh.sign, { sessionToken, data: data.slice().buffer });
  return new Uint8Array(signature);
}

const run = (command: ReadonlyArray<string>) => runInDirectory({ directory: SCRATCH_DIR, command });

async function refusal(call: Promise<unknown>): Promise<string> {
  const error = await call.then(() => undefined, (cause: unknown) => cause);
  expect(error).toBeInstanceOf(ConvexError);
  return String((error as ConvexError<string>).data);
}

describe("the account's SSH key", () => {
  test("exists as soon as sign-up returns, as an ed25519 OpenSSH public key that ssh-keygen reads", async () => {
    const sessionToken = await signedIn();
    const { publicKey } = await client.query(api.ssh.publicKey, { sessionToken });
    expect(publicKey).toMatch(/^ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI[A-Za-z0-9+/]+=* jive\.sh$/);
    expect(await client.query(api.ssh.publicKey, { sessionToken })).toEqual({ publicKey });
    writeFileSync(resolve(SCRATCH_DIR, "key.pub"), `${publicKey}\n`);
    const fingerprint = await run(["ssh-keygen", "-l", "-f", "key.pub"]);
    expect(fingerprint.exitCode, fingerprint.output).toBe(0);
    expect(fingerprint.output).toContain("(ED25519)");

    const other = await client.query(api.ssh.publicKey, { sessionToken: await signedIn() });
    expect(other.publicKey.split(" ")[1]).not.toBe(publicKey.split(" ")[1]);
  }, TIMEOUT);

  test("is stored sealed under CONNECTION_KEY", async () => {
    const sessionToken = await signedIn();
    const stored = JSON.parse(await convex(["run", "ssh:sealedKey", JSON.stringify({ sessionToken })]));
    expect(stored.sealed.keyVersion).toBe(1);
    expect(stored.sealed.sealedPrivateKey).toMatch(/^[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]+$/);
    // A PKCS#8 Ed25519 key in the clear starts with this DER prefix, base64 "MC4CAQAwBQYDK2Vw".
    expect(stored.sealed.sealedPrivateKey).not.toContain("MC4CAQAwBQYDK2Vw");
  }, TIMEOUT);
});

describe("signing", () => {
  test("signs a git commit: the SSHSIG signature ssh-keygen -Y sign would build over an agent checks out", async () => {
    const sessionToken = await signedIn();
    const { publicKey } = await client.query(api.ssh.publicKey, { sessionToken });
    const commit = text("tree 4b825dc642cb6eb9a060e54bf8d69288fbee4904\nauthor Jive <a@jive.sh> 1793522489 +0000\n\nsigned on the server\n");

    const signature = await sign(sessionToken, await sshSignedData({ namespace: "git", message: commit }));

    const verified = await verifySshSignature({ namespace: "git", directory: SCRATCH_DIR, publicKey, signature, message: commit });
    expect(verified.exitCode, verified.output).toBe(0);
    expect(verified.output).toContain('Good "git" signature for alex@jive.sh');

    const tampered = await verifySshSignature({ namespace: "git", directory: SCRATCH_DIR, publicKey, signature, message: text("another commit") });
    expect(tampered.exitCode).not.toBe(0);
  }, TIMEOUT);

  test("legacy clients sign files without a repository or membership until direct signing migrates", async () => {
    const sessionToken = await signedIn();
    expect(await client.query(api.organizations.list, { sessionToken })).toEqual([]);
    const { publicKey } = await client.query(api.ssh.publicKey, { sessionToken });
    const message = text("release archive");
    const data = await sshSignedData({ namespace: "file", message });
    const signature = await sign(sessionToken, data);
    const input = { directory: SCRATCH_DIR, publicKey, message, signature };
    const verified = await verifySshSignature({ ...input, namespace: "file" });
    expect(verified.exitCode, verified.output).toBe(0);
    expect((await verifySshSignature({ ...input, namespace: "git" })).exitCode).not.toBe(0);
    await client.mutation(api.sessions.signOut, { sessionToken });
    expect(await refusal(sign(sessionToken, data))).toContain("no live session");
  }, TIMEOUT);

  test.each([{ user: "git" }, { user: "operator" }])("legacy SSH authenticates $user without repository context", async ({ user }) => {
    const sessionToken = await signedIn();
    const { publicKey } = await client.query(api.ssh.publicKey, { sessionToken });
    // RFC 4252 §7's signed data: session id, SSH_MSG_USERAUTH_REQUEST, user, service, "publickey", TRUE, algorithm, key.
    const blob = concat(sshString(crypto.getRandomValues(new Uint8Array(32))), Uint8Array.from([50]), sshString(text(user)),
      sshString(text("ssh-connection")), sshString(text("publickey")), Uint8Array.from([1]), sshString(text("ssh-ed25519")), sshString(keyBlobOf(publicKey)));
    const signature = await sign(sessionToken, blob);

    const view = new DataView(signature.buffer, signature.byteOffset);
    const algorithmLength = view.getUint32(0);
    expect(new TextDecoder().decode(signature.slice(4, 4 + algorithmLength))).toBe("ssh-ed25519");
    const raw = signature.slice(8 + algorithmLength);
    expect(raw.length).toBe(64);
    const rawPublicKey = keyBlobOf(publicKey).slice(4 + 11 + 4);
    const key = await crypto.subtle.importKey("raw", rawPublicKey, { name: "Ed25519" }, false, ["verify"]);
    expect(await crypto.subtle.verify({ name: "Ed25519" }, key, raw, blob)).toBe(true);
    expect(await crypto.subtle.verify({ name: "Ed25519" }, key, raw, concat(blob, Uint8Array.from([0])))).toBe(false);
  }, TIMEOUT);

  test("refuses a made-up or revoked session", async () => {
    const data = text("anything").buffer;
    expect(await refusal(client.action(api.ssh.sign, { sessionToken: "jive_not-a-token", data }))).toContain("no live session");

    const sessionToken = await signedIn();
    await client.mutation(api.sessions.signOut, { sessionToken });
    expect(await refusal(client.action(api.ssh.sign, { sessionToken, data }))).toContain("no live session");
    expect(await refusal(client.query(api.ssh.publicKey, { sessionToken }))).toContain("no live session");
  }, TIMEOUT);
});

describe("every account has its key", () => {
  test("an account the seed command creates gets its key too", async () => {
    const webAuthnUserId = crypto.randomUUID();
    const seeded = JSON.parse(await convex(["run", "seed:accountWithPasskey", JSON.stringify({
      webAuthnUserId, credentialId: `seeded-${webAuthnUserId}`, publicKey: "not-used-here", passkeyCreatedAt: 1,
    })])) as { username: string; created: boolean };
    expect(seeded.created).toBe(true);
    const accounts = async () => JSON.parse(await convex(["run", "ssh:accounts", "{}"])) as Array<{ accountId: string; username: string }>;
    const seededAccount = (await accounts()).find((account) => account.username === seeded.username)!;
    // The seed is a mutation, so the key is made by the action it schedules; wait for it.
    let key = null;
    for (let attempt = 0; attempt < 20 && key === null; attempt += 1) {
      key = JSON.parse(await convex(["run", "--component", "accountKeys", "ssh:publicKey", JSON.stringify({ accountId: seededAccount.accountId })]));
      if (key === null) await Bun.sleep(500);
    }
    expect(key).toMatchObject({ publicKey: expect.stringMatching(new RegExp(`^ssh-ed25519 \\S+ jive\\.sh$`)) });
  }, TIMEOUT);

  test("the deploy's after-deploy step finds every account with a key, and creates none twice", async () => {
    const args = JSON.stringify({ sourceCommitSha: "after-deploy-test", environment: "latest" });
    const first = JSON.parse(await convex(["run", "ssh:afterDeploy", args])) as { accounts: number; created: number };
    expect(first.accounts).toBeGreaterThan(0);
    const second = JSON.parse(await convex(["run", "ssh:afterDeploy", args])) as { accounts: number; created: number };
    expect(second).toEqual({ accounts: first.accounts, created: 0 });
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
    expect(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, publicKey, signedBytes, text("ceremony"))).toBe(true);

    const fromComponent = JSON.parse(await convex(["run", "npmConnection:sign", JSON.stringify({
      organizationId,
      challenge: { $bytes: challenge },
    }), "--component", "accountKeys"])) as { credentialId: string; signature: { $bytes: string } };
    expect(fromComponent.credentialId).toBe(ensured.credentialId);
    expect(await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      publicKey,
      fromBase64(fromComponent.signature.$bytes),
      text("ceremony"),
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
