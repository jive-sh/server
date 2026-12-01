import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { ConvexHttpClient } from "convex/browser";
import { ConvexError } from "convex/values";
import { api } from "../convex/_generated/api";
import { joinDevices } from "../convex/model/linkedDevices";
import { checkInMessage, claimMessage, openMessage } from "../convex/model/machineKeys";
import { machineKeyNameOf } from "../convex/model/naming";
import { SESSION_MS, addPasskeyPermission } from "../convex/model/sessions";
import { sha256Hex, toBase64Url } from "../convex/model/tokens";
import { registerAccount } from "./support/accounts";
import { SERVER_DIR, TEST_CONNECTION_KEY, TIMEOUT, convex, generateGithubActionsJwks, initLocalDeployment, localSiteUrl, startDevServer, type DevServer } from "./support/localBackend";
import { createSoftwarePasskey, type SoftwarePasskey } from "./support/softwareAuthenticator";

/**
 * The account's linked devices, inside Convex's runtime: each device is one row however many sessions it opens, says
 * what it is with a check-in that proves it, and keeps a login history; every call acts only on the caller's account.
 */

/** Where this test writes the rows it imports; gitignored and deleted afterwards. */
const SCRATCH_DIR = resolve(SERVER_DIR, ".test-home", "linked-devices");
const TORONTO = { city: "Toronto", region: "Ontario", countryCode: "CA", latitude: 43.7, longitude: -79.4 };

let fakes: ReturnType<typeof Bun.serve>;
let lookups = 0;
/** The push tokens the fake push service was sent to. */
let pushed: Array<string> = [];
let devServer: DevServer | undefined;
let client: ConvexHttpClient;

beforeAll(async () => {
  fakes = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname.startsWith("/ip/")) {
        lookups += 1;
        return Response.json({ city: "Toronto", region: "Ontario", country: { short_name: "CA" }, latitude: 43.70011, longitude: -79.4163 });
      }
      const messages = await request.json() as Array<{ readonly to: string }>;
      pushed.push(...messages.map(({ to }) => to));
      return Response.json({ data: messages.map(() => ({ status: "ok", id: crypto.randomUUID() })) });
    },
  });
  await initLocalDeployment({
    GITHUB_ACTIONS_JWKS: (await generateGithubActionsJwks()).jwks,
    WEBSITE_DOMAIN: "jive.sh",
    CONNECTION_KEY: TEST_CONNECTION_KEY,
    EXPO_PUSH_URL: `http://127.0.0.1:${fakes.port}/push`,
    IP_LOCATION_URL: `http://127.0.0.1:${fakes.port}/ip`,
  });
  devServer = await startDevServer();
  client = new ConvexHttpClient(devServer.url);
  mkdirSync(SCRATCH_DIR, { recursive: true });
}, TIMEOUT);

afterAll(async () => {
  await devServer?.stop();
  fakes?.stop(true);
  rmSync(SCRATCH_DIR, { recursive: true, force: true });
});

const randomSecret = () => toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
const pushToken = () => `ExponentPushToken[${crypto.randomUUID().replaceAll("-", "")}]`;

async function newAccount() {
  const passkey = await createSoftwarePasskey("jive.sh");
  return { passkey, ...await registerAccount(client, passkey) };
}

async function signIn(passkey: SoftwarePasskey, input: { readonly signInRequestId?: string; readonly trustedMachineName?: string } = {}) {
  const { options } = await client.action(api.auth.signInOptions, {});
  return (await client.action(api.auth.signIn, { challenge: options.challenge, response: await passkey.signIn(options), ...input })).sessionToken;
}

async function refusal(call: Promise<unknown>): Promise<string> {
  const error = await call.then(() => undefined, (cause: unknown) => cause);
  expect(error).toBeInstanceOf(ConvexError);
  return String((error as ConvexError<string>).data);
}

interface CheckIn {
  readonly sessionToken: string;
  readonly deviceSecret: string;
  readonly kind: "phone" | "browser";
  readonly osName: string;
  readonly expoPushToken?: string;
}

async function post(input: { readonly path: string; readonly body: unknown; readonly ipAddress?: string }) {
  const response = await fetch(`${localSiteUrl()}${input.path}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-forwarded-for": input.ipAddress ?? "203.0.113.7" },
    body: JSON.stringify(input.body),
  });
  return { status: response.status, body: await response.json() as { readonly status: string; readonly reason?: string }, headers: response.headers };
}
const checkIn = async (body: CheckIn, ipAddress?: string) => (await post({ path: "/device-check-in", body, ...(ipAddress === undefined ? {} : { ipAddress }) })).body;
const phone = (sessionToken: string, deviceSecret: string, more: Partial<CheckIn> = {}) => checkIn({ sessionToken, deviceSecret, kind: "phone", osName: "Pixel 10 Pro", ...more });

interface MachineKey {
  readonly publicKey: string;
  sign(message: string): Promise<string>;
}

async function createMachineKey(): Promise<MachineKey> {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
  return {
    publicKey: toBase64Url(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey))),
    sign: async (message) => toBase64Url(new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.privateKey, new TextEncoder().encode(message)))),
  };
}

async function computerCheckIn(input: {
  readonly sessionToken: string;
  readonly key: MachineKey;
  readonly osName?: string;
  readonly signer?: MachineKey;
  readonly signedAt?: number;
  readonly signedFor?: string;
  readonly signedName?: string;
  readonly renew?: true;
  readonly unsignedRenewal?: boolean;
}) {
  const machine = { publicKey: input.key.publicKey, osName: input.osName ?? "agenticloud", keyStorage: "file" };
  const signedAt = input.signedAt ?? Date.now();
  const message = checkInMessage({ ...machine, osName: input.signedName ?? machine.osName, signedAt, sessionTokenHash: await sha256Hex(input.signedFor ?? input.sessionToken), ...(input.unsignedRenewal || input.renew === undefined ? {} : { renew: input.renew }) });
  return (await post({ path: "/computer-check-in", body: { sessionToken: input.sessionToken, machine, signedAt, signature: await (input.signer ?? input.key).sign(message), ...(input.renew === true ? { renew: true } : {}) } })).body;
}

async function openForMachine(input: { readonly key: MachineKey; readonly previousSessionToken: string; readonly programs?: ReadonlyArray<string> }) {
  const signedAt = Date.now();
  const { body } = await post({
    path: "/sign-in-requests",
    body: {
      previousSessionToken: input.previousSessionToken,
      machine: { publicKey: input.key.publicKey, osName: "Alex's MacBook Pro", keyStorage: "file" },
      signedAt,
      signature: await input.key.sign(openMessage({ publicKey: input.key.publicKey, signedAt })),
      callers: [{ programs: input.programs ?? ["zsh", "jive login"] }],
    },
  });
  return (body as unknown as { readonly request: { readonly requestId: string; readonly claimSecret: string } }).request;
}

async function claim(request: { readonly requestId: string; readonly claimSecret: string }, key?: MachineKey): Promise<string> {
  const claimed = await client.action(api.signInRequests.claim, {
    requestId: request.requestId,
    claimSecret: request.claimSecret,
    ...(key === undefined ? {} : { signature: await key.sign(claimMessage(request.requestId)) }),
  });
  if (claimed.status !== "approved") throw new Error(`claim answered ${claimed.status}`);
  return claimed.sessionToken;
}

const devicesOf = async (sessionToken: string) => (await client.query(api.linkedDevices.list, { sessionToken })).devices;
const thisDevice = async (sessionToken: string) => {
  const own = (await devicesOf(sessionToken)).filter((device) => device.thisDevice);
  expect(own).toHaveLength(1);
  return own[0]!;
};
const historyOf = async (sessionToken: string, deviceId: string) => await client.query(api.linkedDevices.history, { sessionToken, deviceId });
const inlineQuery = async (code: string) => JSON.parse((await convex(["run", "--inline-query", code])).trim()) as unknown;

/** The requests in the history of every device the account lists. */
const requestsUnderAnyDeviceOf = async (sessionToken: string) => {
  const histories = await Promise.all((await devicesOf(sessionToken)).map(({ deviceId }) => historyOf(sessionToken, deviceId)));
  return histories.flat().filter(({ event }) => event === "request");
};

async function importRows(table: string, rows: ReadonlyArray<unknown>): Promise<void> {
  const file = resolve(SCRATCH_DIR, `${table}-${crypto.randomUUID()}.jsonl`);
  writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`);
  await convex(["import", "--table", table, "--append", "--yes", file]);
}

const accountIdOf = async (username: string) =>
  await inlineQuery(`return (await ctx.db.query("accounts").withIndex("by_username", (q) => q.eq("username", "${username}")).first())._id`) as string;

/** A session as the server wrote them before 0.26.0: with no device. */
async function sessionFromBefore(input: { readonly accountId: string; readonly expiresAt?: number; readonly createdAt?: number }): Promise<string> {
  const sessionToken = `jive_before-${crypto.randomUUID()}`;
  const createdAt = input.createdAt ?? Date.now() - 1000;
  await importRows("sessions", [{ accountId: input.accountId, tokenHash: await sha256Hex(sessionToken), origin: "signInRequest", createdAt, expiresAt: input.expiresAt ?? createdAt + SESSION_MS }]);
  return sessionToken;
}

describe("a device signed in with a passkey", () => {
  test("is listed with nothing invented until it checks in, and then under what it says it is and where it is", async () => {
    const account = await newAccount();
    const before = Date.now();
    const unknown = await thisDevice(account.sessionToken);
    expect(Object.keys(unknown).sort()).toEqual(["activeNow", "deviceId", "kind", "lastActiveAt", "signedIn", "signedInAt", "thisDevice"]);
    expect(unknown).toMatchObject({ kind: "unknown", signedIn: true, activeNow: true });

    expect(await phone(account.sessionToken, randomSecret())).toEqual({ status: "recorded" });
    const known = await thisDevice(account.sessionToken);
    expect(known).toEqual({
      deviceId: unknown.deviceId,
      name: "Pixel 10 Pro",
      osName: "Pixel 10 Pro",
      kind: "phone",
      thisDevice: true,
      signedIn: true,
      activeNow: true,
      lastActiveAt: expect.any(Number) as unknown as number,
      signedInAt: unknown.signedInAt!,
      ipAddress: "203.0.113.7",
      location: TORONTO,
      remoteApproval: "off",
    });
    expect(known.lastActiveAt!).toBeGreaterThanOrEqual(before);
    expect((await client.query(api.linkedDevices.list, { sessionToken: account.sessionToken })).activeWithinMs).toBe(15 * 60 * 1000);
    expect(await historyOf(account.sessionToken, known.deviceId)).toEqual([
      { at: unknown.signedInAt!, event: "signIn", outcome: "signedIn", ipAddress: "203.0.113.7", location: TORONTO },
    ]);
  }, TIMEOUT);

  test("is one row however many sessions it opens, while a browser and another phone are rows of their own", async () => {
    const account = await newAccount();
    const secret = randomSecret();
    await phone(account.sessionToken, secret);
    const { deviceId } = await thisDevice(account.sessionToken);
    for (let again = 0; again < 2; again += 1) {
      const next = await signIn(account.passkey);
      expect((await thisDevice(next)).deviceId).not.toBe(deviceId);
      await phone(next, secret);
      expect((await thisDevice(next)).deviceId).toBe(deviceId);
    }
    expect(await devicesOf(account.sessionToken)).toHaveLength(1);
    expect(await historyOf(account.sessionToken, deviceId)).toHaveLength(3);

    const browser = await signIn(account.passkey);
    await checkIn({ sessionToken: browser, deviceSecret: randomSecret(), kind: "browser", osName: "Chrome on macOS" });
    const otherPhone = await signIn(account.passkey);
    await phone(otherPhone, randomSecret(), { osName: "Pixel 9" });
    const listed = await devicesOf(browser);
    expect(listed[0]).toMatchObject({ thisDevice: true, name: "Chrome on macOS", kind: "browser" });
    expect(listed[0]).not.toHaveProperty("remoteApproval");
    expect(listed[0]).not.toHaveProperty("trusted");
    expect(listed.map(({ name }) => name)).toEqual(["Chrome on macOS", "Pixel 9", "Pixel 10 Pro"]);
  }, TIMEOUT);

  test("a device out of use is not active, and one nothing can recognise leaves the list when its session ends", async () => {
    const account = await newAccount();
    await phone(account.sessionToken, randomSecret());
    const accountId = await accountIdOf(account.username);
    // Last used 20 minutes ago: a session ends a day after its last use.
    await sessionFromBefore({ accountId, createdAt: Date.now() - 60 * 60_000, expiresAt: Date.now() - 20 * 60_000 + SESSION_MS });
    await sessionFromBefore({ accountId, createdAt: Date.now() - 3 * SESSION_MS, expiresAt: Date.now() - 1000 });
    await convex(["run", "linkedDevices:backfill", "{}"]);
    const listed = await devicesOf(account.sessionToken);
    expect(listed).toHaveLength(2);
    expect(listed[1]).toMatchObject({ kind: "unknown", signedIn: true, activeNow: false, thisDevice: false });
    expect(Math.abs(listed[1]!.lastActiveAt! - (Date.now() - 20 * 60_000))).toBeLessThan(60_000);

    const gone = await signIn(account.passkey);
    const { deviceId } = await thisDevice(gone);
    await client.mutation(api.sessions.signOut, { sessionToken: gone });
    expect((await devicesOf(account.sessionToken)).map((device) => device.deviceId)).not.toContain(deviceId);
  }, TIMEOUT);

  test("a check-in does not extend the session, looks a place up once per address, and says nothing to a browser of another site", async () => {
    const account = await newAccount();
    const secret = randomSecret();
    const ends = async () => (await client.query(api.accounts.me, { sessionToken: account.sessionToken }))!.sessionExpiresAt;
    const before = await ends();
    const lookedUp = lookups;
    await phone(account.sessionToken, secret);
    await phone(account.sessionToken, secret);
    expect(await ends()).toBe(before);
    expect(lookups - lookedUp).toBe(1);
    const { headers } = await post({ path: "/device-check-in", body: {} });
    expect(headers.get("access-control-allow-origin")).toBe("https://jive.sh");
    const preflight = await fetch(`${localSiteUrl()}/device-check-in`, { method: "OPTIONS", headers: { origin: "https://evil.example", "access-control-request-method": "POST" } });
    expect(preflight.headers.get("access-control-allow-origin")).toBe("https://jive.sh");
    expect(preflight.headers.get("access-control-allow-credentials")).toBeNull();
  }, TIMEOUT);

  test("a session of an identified device is refused another identity, and a bad report or session records nothing", async () => {
    const account = await newAccount();
    const secret = randomSecret();
    await phone(account.sessionToken, secret);
    const refused = { status: "refused", reason: "that session belongs to another device" };
    expect(await phone(account.sessionToken, randomSecret(), { osName: "Thief" })).toEqual(refused);
    expect(await computerCheckIn({ sessionToken: account.sessionToken, key: await createMachineKey(), osName: "Thief" })).toEqual(refused);
    const unidentified = await signIn(account.passkey);
    expect(await phone(unidentified, "short")).toEqual({ status: "refused", reason: "deviceSecret must be at least 32 random bytes, base64url" });
    await client.mutation(api.sessions.signOut, { sessionToken: unidentified });
    expect(await phone("jive_unknown", secret)).toEqual({ status: "refused", reason: "The session token opens no live session. Sign in again." });
    expect((await post({ path: "/device-check-in", body: { sessionToken: account.sessionToken } })).status).toBe(400);
    expect((await post({ path: "/computer-check-in", body: { sessionToken: account.sessionToken } })).status).toBe(400);
    expect(await devicesOf(account.sessionToken)).toMatchObject([{ name: "Pixel 10 Pro", kind: "phone" }]);
  }, TIMEOUT);
});

describe("a computer", () => {
  test("a machine's requests and approvals are its history, with who approved them, and its sessions are one row", async () => {
    const account = await newAccount();
    await phone(account.sessionToken, randomSecret());
    const phoneDevice = await thisDevice(account.sessionToken);
    const key = await createMachineKey();
    const first = await openForMachine({ key, previousSessionToken: account.sessionToken, programs: ["launchd", "agenticloud-connect", "jive login"] });
    const approver = await signIn(account.passkey, { signInRequestId: first.requestId });
    const machineSession = await claim(first, key);
    const machine = await thisDevice(machineSession);
    expect(machine).toMatchObject({ name: "Alex's MacBook Pro", kind: "computer", trusted: false, keyName: await machineKeyNameOf(key.publicKey), ipAddress: "203.0.113.7", location: TORONTO, signedIn: true, activeNow: true });
    expect(machine).not.toHaveProperty("remoteApproval");
    const approverDevice = await thisDevice(approver);
    expect(await historyOf(account.sessionToken, machine.deviceId)).toEqual([{
      at: expect.any(Number) as unknown as number,
      event: "request",
      outcome: "approved",
      ipAddress: "203.0.113.7",
      location: TORONTO,
      programs: [["launchd", "agenticloud-connect", "jive login"]],
      approvedBy: { deviceId: approverDevice.deviceId },
    }]);

    // A request waiting, with a program that joined it, then one that ran out.
    const second = await openForMachine({ key, previousSessionToken: machineSession });
    await client.action(api.signInRequests.addCaller, { requestId: second.requestId, claimSecret: second.claimSecret, caller: { programs: ["bash", "jive init"] } });
    expect((await historyOf(account.sessionToken, machine.deviceId))[0]).toMatchObject({ event: "request", outcome: "pending", programs: [["zsh", "jive login"], ["bash", "jive init"]] });
    await convex(["run", "signInRequests:deleteRequest", JSON.stringify({ id: second.requestId })]);
    expect((await historyOf(account.sessionToken, machine.deviceId))[0]).toMatchObject({ event: "request", outcome: "expired" });

    const third = await openForMachine({ key, previousSessionToken: machineSession });
    await signIn(account.passkey, { signInRequestId: third.requestId });
    const again = await claim(third, key);
    expect((await thisDevice(again)).deviceId).toBe(machine.deviceId);
    // The request it was approved from is deleted later; its history stays.
    await convex(["run", "signInRequests:deleteRequest", JSON.stringify({ id: third.requestId })]);
    expect((await historyOf(account.sessionToken, machine.deviceId)).map(({ outcome }) => outcome)).toEqual(["approved", "expired", "approved"]);
    expect((await devicesOf(machineSession)).map(({ deviceId }) => deviceId)).toContain(phoneDevice.deviceId);
  }, TIMEOUT);

  test("the approver's check-in names it in the machine's history", async () => {
    const account = await newAccount();
    const secret = randomSecret();
    await phone(account.sessionToken, secret);
    const key = await createMachineKey();
    const request = await openForMachine({ key, previousSessionToken: account.sessionToken });
    const approving = await signIn(account.passkey, { signInRequestId: request.requestId });
    await phone(approving, secret);
    const { deviceId } = await thisDevice(await claim(request, key));
    expect((await historyOf(account.sessionToken, deviceId))[0]).toMatchObject({ approvedBy: { deviceId: (await thisDevice(account.sessionToken)).deviceId, name: "Pixel 10 Pro" } });
  }, TIMEOUT);

  test("jive-daemon names the computer a session from before is on, signed with its key, and that never trusts it", async () => {
    const account = await newAccount();
    const accountId = await accountIdOf(account.username);
    const sessionToken = await sessionFromBefore({ accountId });
    await convex(["run", "linkedDevices:backfill", "{}"]);
    const before = await thisDevice(sessionToken);
    expect(before).toMatchObject({ kind: "unknown", signedIn: true });
    expect(before).not.toHaveProperty("name");
    // Whoever holds its token can sign with the account's SSH key, so that says nothing of what the device is.
    await client.action(api.ssh.sign, { sessionToken, data: new Uint8Array([1, 2, 3]).buffer });
    expect(await thisDevice(sessionToken)).toMatchObject({ kind: "unknown" });

    const key = await createMachineKey();
    const ends = async () => (await client.query(api.accounts.me, { sessionToken }))!.sessionExpiresAt;
    const ended = await ends();
    expect(await computerCheckIn({ sessionToken, key })).toEqual({ status: "recorded" });
    expect(await ends()).toBe(ended);
    expect(await thisDevice(sessionToken)).toMatchObject({ deviceId: before.deviceId, name: "agenticloud", kind: "computer", trusted: false, keyName: await machineKeyNameOf(key.publicKey), ipAddress: "203.0.113.7", location: TORONTO });
    expect(await client.query(api.machines.list, { sessionToken })).toMatchObject([{ name: "agenticloud", trusted: false, keyStorage: "file" }]);
    // Again, after the person trusted and renamed it: neither changes.
    await client.mutation(api.linkedDevices.trust, { sessionToken: account.sessionToken, deviceId: before.deviceId, nickname: "Cloud box" });
    expect(await computerCheckIn({ sessionToken, key })).toEqual({ status: "recorded" });
    expect(await thisDevice(sessionToken)).toMatchObject({ name: "Cloud box", osName: "agenticloud", trusted: true });
  }, TIMEOUT);

  test("a check-in not signed by the key it names, for this session and this name, now, is refused", async () => {
    const account = await newAccount();
    const sessionToken = await sessionFromBefore({ accountId: await accountIdOf(account.username) });
    await convex(["run", "linkedDevices:backfill", "{}"]);
    const key = await createMachineKey();
    const unsigned = { status: "refused", reason: "the check-in was not signed by the machine key it names" };
    expect(await computerCheckIn({ sessionToken, key, signer: await createMachineKey() })).toEqual(unsigned);
    expect(await computerCheckIn({ sessionToken, key, signedFor: account.sessionToken })).toEqual(unsigned);
    expect(await computerCheckIn({ sessionToken, key, signedName: "another name" })).toEqual(unsigned);
    expect(await computerCheckIn({ sessionToken, key, renew: true, unsignedRenewal: true })).toEqual(unsigned);
    expect(await computerCheckIn({ sessionToken, key, signedAt: Date.now() - 10 * 60_000 })).toEqual({ status: "refused", reason: "the machine's clock is more than 5 minutes from Jive's" });
    expect((await computerCheckIn({ sessionToken: "jive_unknown", key })).reason).toContain("no live session");
    expect(await thisDevice(sessionToken)).not.toHaveProperty("name");
    const baseline = (await client.query(api.accounts.me, { sessionToken }))!.sessionExpiresAt;
    expect(await computerCheckIn({ sessionToken, key, renew: true })).toEqual({ status: "recorded" });
    expect((await client.query(api.accounts.me, { sessionToken }))!.sessionExpiresAt).toBeGreaterThan(baseline);
    // Once one key named it, another key can't.
    await computerCheckIn({ sessionToken, key });
    expect(await computerCheckIn({ sessionToken, key: await createMachineKey(), osName: "Thief" })).toEqual({ status: "refused", reason: "that session belongs to another device" });
    expect(await thisDevice(sessionToken)).toMatchObject({ name: "agenticloud" });
  }, TIMEOUT);

  test("a session from before joins the computer its key already names, and a machine's claim brings along its last session", async () => {
    const account = await newAccount();
    const accountId = await accountIdOf(account.username);
    const key = await createMachineKey();
    const request = await openForMachine({ key, previousSessionToken: account.sessionToken });
    await signIn(account.passkey, { signInRequestId: request.requestId, trustedMachineName: "Work laptop" });
    const { deviceId } = await thisDevice(await claim(request, key));
    const old = await sessionFromBefore({ accountId });
    await convex(["run", "linkedDevices:backfill", "{}"]);
    expect((await thisDevice(old)).deviceId).not.toBe(deviceId);
    await computerCheckIn({ sessionToken: old, key });
    expect(await thisDevice(old)).toMatchObject({ deviceId, name: "Work laptop", trusted: true });

    // A request naming no machine but its last session, which a passkey approved, is a computer's.
    const unnamed = await client.action(api.signInRequests.open, { previousSessionToken: account.sessionToken });
    await signIn(account.passkey, { signInRequestId: unnamed.requestId });
    const second = await claim(unnamed);
    const bringing = await openForMachine({ key, previousSessionToken: second });
    await signIn(account.passkey, { signInRequestId: bringing.requestId });
    await claim(bringing, key);
    expect((await thisDevice(second)).deviceId).toBe(deviceId);

    // A request naming an identified device's session as its last one moves nothing.
    const thief = await createMachineKey();
    const stolen = await openForMachine({ key: thief, previousSessionToken: account.sessionToken });
    await phone(account.sessionToken, randomSecret());
    const phoneId = (await thisDevice(account.sessionToken)).deviceId;
    await signIn(account.passkey, { signInRequestId: stolen.requestId });
    await claim(stolen, thief);
    expect((await thisDevice(account.sessionToken)).deviceId).toBe(phoneId);
  }, TIMEOUT);

  test("a device that is identified, or of another account, never joins another", async () => {
    const row = (more: Record<string, unknown>) => ({ _id: crypto.randomUUID(), accountId: "a", kind: "unknown", trusted: false, firstSeenAt: 1, ...more }) as never;
    let touched = 0;
    const db = new Proxy({}, { get: () => { touched += 1; throw new Error("the database was used"); } }) as never;
    for (const { from, into } of [
      { from: row({ publicKey: "k" }), into: row({}) },
      { from: row({ secretHash: "s" }), into: row({}) },
      { from: row({}), into: row({ accountId: "b" }) },
    ]) await joinDevices(db, { from, into }).catch(() => undefined);
    expect(touched).toBe(0);
  }, TIMEOUT);

  test("a request from a machine the account never let in is under no device's history until it is approved, then under its own", async () => {
    const account = await newAccount();
    await phone(account.sessionToken, randomSecret());
    const known = await createMachineKey();
    const letIn = await openForMachine({ key: known, previousSessionToken: account.sessionToken });
    await signIn(account.passkey, { signInRequestId: letIn.requestId });
    const computerSession = await claim(letIn, known);
    const before = await requestsUnderAnyDeviceOf(account.sessionToken);
    expect(before).toHaveLength(1);

    // Whoever holds an old token of either device names it as their last session: with a key of their own, or with none.
    for (const previousSessionToken of [account.sessionToken, computerSession]) {
      const request = await openForMachine({ key: await createMachineKey(), previousSessionToken, programs: ["made up", "by the sender"] });
      expect(await requestsUnderAnyDeviceOf(account.sessionToken)).toEqual(before);
      await convex(["run", "signInRequests:deleteRequest", JSON.stringify({ id: request.requestId })]);
      expect(await requestsUnderAnyDeviceOf(account.sessionToken)).toEqual(before);
      await client.action(api.signInRequests.open, { previousSessionToken });
      expect(await requestsUnderAnyDeviceOf(account.sessionToken)).toEqual(before);
    }

    const own = await createMachineKey();
    const approved = await openForMachine({ key: own, previousSessionToken: computerSession, programs: ["zsh", "jive init"] });
    await signIn(account.passkey, { signInRequestId: approved.requestId });
    const { deviceId } = await thisDevice(await claim(approved, own));
    expect(await historyOf(account.sessionToken, deviceId)).toMatchObject([{ outcome: "approved", programs: [["zsh", "jive init"]] }]);
    expect(await requestsUnderAnyDeviceOf(account.sessionToken)).toHaveLength(2);
  }, TIMEOUT);

  test("a machine's claim moves no session of a browser or phone, nor of a device not known to be a computer", async () => {
    const account = await newAccount();
    const approving = await signIn(account.passkey);
    await client.mutation(api.approvalDevices.enable, { sessionToken: approving, expoPushToken: pushToken(), label: "Pixel 10 Pro" });
    const fromBefore = await sessionFromBefore({ accountId: await accountIdOf(account.username) });
    await convex(["run", "linkedDevices:backfill", "{}"]);
    // Not one of them has checked in, so nothing identifies them yet.
    for (const previousSessionToken of [account.sessionToken, approving, fromBefore]) {
      const before = (await thisDevice(previousSessionToken)).deviceId;
      const key = await createMachineKey();
      const named = await openForMachine({ key, previousSessionToken });
      await signIn(account.passkey, { signInRequestId: named.requestId });
      const machine = (await thisDevice(await claim(named, key))).deviceId;
      const unnamed = await client.action(api.signInRequests.open, { previousSessionToken });
      await signIn(account.passkey, { signInRequestId: unnamed.requestId });
      const program = (await thisDevice(await claim(unnamed))).deviceId;
      expect({ device: (await thisDevice(previousSessionToken)).deviceId, distinct: new Set([before, machine, program]).size }).toEqual({ device: before, distinct: 3 });
    }
    expect(await thisDevice(approving)).toMatchObject({ kind: "phone", remoteApproval: "on" });
  }, TIMEOUT);

  test("signing with the SSH key makes no session one that a machine's claim moves", async () => {
    const account = await newAccount();
    const before = (await thisDevice(account.sessionToken)).deviceId;
    await client.action(api.ssh.sign, { sessionToken: account.sessionToken, data: new Uint8Array([1]).buffer });
    const key = await createMachineKey();
    const request = await openForMachine({ key, previousSessionToken: account.sessionToken });
    await signIn(account.passkey, { signInRequestId: request.requestId });
    await claim(request, key);
    expect((await thisDevice(account.sessionToken)).deviceId).toBe(before);
  }, TIMEOUT);

  test("a request from an unknown machine is not an unnamed computer's, though it names that computer's session", async () => {
    const account = await newAccount();
    const open = await client.action(api.signInRequests.open, { previousSessionToken: account.sessionToken });
    await signIn(account.passkey, { signInRequestId: open.requestId });
    const computerSession = await claim(open);
    const { deviceId } = await thisDevice(computerSession);
    await openForMachine({ key: await createMachineKey(), previousSessionToken: computerSession, programs: ["made up"] });
    expect((await historyOf(account.sessionToken, deviceId)).map(({ outcome }) => outcome)).toEqual(["approved"]);
    // Its own request, which names no machine, is.
    await client.action(api.signInRequests.open, { previousSessionToken: computerSession });
    expect((await historyOf(account.sessionToken, deviceId)).map(({ outcome }) => outcome)).toEqual(["pending", "approved"]);
  }, TIMEOUT);

  test("two computers of one account are two rows, each under its own key and its own trust", async () => {
    const account = await newAccount();
    const sessionsOf = async (input: { readonly key: MachineKey; readonly trustedMachineName?: string }) => {
      const request = await openForMachine({ key: input.key, previousSessionToken: account.sessionToken });
      await signIn(account.passkey, { signInRequestId: request.requestId, ...(input.trustedMachineName === undefined ? {} : { trustedMachineName: input.trustedMachineName }) });
      return await claim(request, input.key);
    };
    const laptopKey = await createMachineKey();
    const boxKey = await createMachineKey();
    const laptop = await thisDevice(await sessionsOf({ key: laptopKey, trustedMachineName: "Work laptop" }));
    const box = await thisDevice(await sessionsOf({ key: boxKey }));
    expect(box.deviceId).not.toBe(laptop.deviceId);
    expect(laptop).toMatchObject({ name: "Work laptop", trusted: true, keyName: await machineKeyNameOf(laptopKey.publicKey) });
    expect(box).toMatchObject({ name: "Alex's MacBook Pro", trusted: false, keyName: await machineKeyNameOf(boxKey.publicKey) });
  }, TIMEOUT);

  test("jive 0.12's requests, which name only their last session, stay one unnamed computer", async () => {
    const account = await newAccount();
    const open = async (previousSessionToken: string) => {
      const request = await client.action(api.signInRequests.open, { previousSessionToken });
      await signIn(account.passkey, { signInRequestId: request.requestId });
      return await claim(request);
    };
    await phone(account.sessionToken, randomSecret());
    const first = await open(account.sessionToken);
    const computer = await thisDevice(first);
    expect(computer).toMatchObject({ kind: "computer", signedIn: true });
    expect(computer).not.toHaveProperty("name");
    expect((await thisDevice(await open(first))).deviceId).toBe(computer.deviceId);
    expect((await thisDevice(account.sessionToken)).deviceId).not.toBe(computer.deviceId);
  }, TIMEOUT);
});

describe("a phone", () => {
  test("a phone link's session says when the link let it in, and its history names who opened it", async () => {
    const account = await newAccount();
    await checkIn({ sessionToken: account.sessionToken, deviceSecret: randomSecret(), kind: "browser", osName: "Chrome on macOS" });
    const { options } = await client.action(api.keychain.phoneLinkChallenge, { sessionToken: account.sessionToken });
    const link = await client.action(api.keychain.openPhoneLink, { sessionToken: account.sessionToken, challenge: options.challenge, response: await account.passkey.signIn(options) });
    const sessionToken = await claim(link);
    const linked = await thisDevice(sessionToken);
    expect(linked.phoneLinkedAt).toBeGreaterThan(Date.now() - 60_000);
    expect((await devicesOf(account.sessionToken)).find(({ deviceId }) => deviceId === linked.deviceId)?.phoneLinkedAt).toBe(linked.phoneLinkedAt!);
    // It stays when the phone says which it is, and joins a row it already had.
    await phone(sessionToken, randomSecret());
    expect((await thisDevice(sessionToken)).phoneLinkedAt).toBe(linked.phoneLinkedAt!);
    expect(await historyOf(account.sessionToken, linked.deviceId)).toMatchObject([
      { event: "phoneLink", outcome: "signedIn", ipAddress: "203.0.113.7", approvedBy: { deviceId: (await thisDevice(account.sessionToken)).deviceId, name: "Chrome on macOS" } },
    ]);
  }, TIMEOUT);

  test("its approval registration from before is a row of its own until the phone checks in with its push token", async () => {
    const account = await newAccount();
    const accountId = await accountIdOf(account.username);
    const token = pushToken();
    await importRows("approvalDevices", [{ accountId, expoPushToken: token, label: "Pixel 10 Pro", createdAt: Date.now() - 1000 }]);
    await convex(["run", "linkedDevices:backfill", "{}"]);
    const listed = await devicesOf(account.sessionToken);
    expect(listed).toHaveLength(2);
    expect(listed[1]).toMatchObject({ name: "Pixel 10 Pro", kind: "phone", remoteApproval: "on", signedIn: false, activeNow: false });
    expect(listed[1]).not.toHaveProperty("signedInAt");

    // Another account's phone naming that push token takes nothing.
    const stranger = await newAccount();
    await phone(stranger.sessionToken, randomSecret(), { expoPushToken: token });
    expect(await thisDevice(stranger.sessionToken)).toMatchObject({ remoteApproval: "off" });
    expect((await devicesOf(account.sessionToken))[1]).toMatchObject({ remoteApproval: "on" });

    await phone(account.sessionToken, randomSecret(), { expoPushToken: token });
    expect(await devicesOf(account.sessionToken)).toMatchObject([{ kind: "phone", thisDevice: true, remoteApproval: "on" }]);
    // Once a device is identified, its registration stays with it.
    const other = await signIn(account.passkey);
    await phone(other, randomSecret(), { expoPushToken: token, osName: "Pixel 9" });
    expect(await thisDevice(other)).toMatchObject({ name: "Pixel 9", remoteApproval: "off" });
    expect(await thisDevice(account.sessionToken)).toMatchObject({ remoteApproval: "on" });
  }, TIMEOUT);

  test("turning on approval from a build that never checks in shows it on that phone", async () => {
    const account = await newAccount();
    await client.mutation(api.approvalDevices.enable, { sessionToken: account.sessionToken, expoPushToken: pushToken(), label: "Pixel 10 Pro" });
    expect(await devicesOf(account.sessionToken)).toMatchObject([{ kind: "phone", name: "Pixel 10 Pro", thisDevice: true, remoteApproval: "on" }]);
  }, TIMEOUT);
});

describe("a push token another account learned", () => {
  const ANOTHER_ACCOUNT = "This phone already gets another account's sign-in requests. Turn phone approval off in that account first.";
  const enable = async (sessionToken: string, expoPushToken: string) => await client.mutation(api.approvalDevices.enable, { sessionToken, expoPushToken, label: "Theirs" });
  const registrationOf = async (token: string) =>
    await inlineQuery(`return (await ctx.db.query("approvalDevices").withIndex("by_expo_push_token", (q) => q.eq("expoPushToken", "${token}")).collect()).map(({ accountId, label, deviceId }) => ({ accountId, label, deviceId: deviceId ?? null }))`);

  /** Another account tries to take the registration: it is refused, nothing of it changes, and the owner's request still rings that phone and no other account's does. */
  async function refusedToEveryoneElse(input: { readonly owner: { readonly sessionToken: string }; readonly token: string }): Promise<void> {
    const before = await registrationOf(input.token);
    expect(before).toHaveLength(1);
    const stranger = await newAccount();
    const identified = await newAccount();
    await phone(identified.sessionToken, randomSecret(), { osName: "Thief" });
    for (const { sessionToken } of [stranger, identified]) {
      for (const call of [() => enable(sessionToken, input.token), () => client.mutation(api.linkedDevices.turnOnRemoteApproval, { sessionToken, expoPushToken: input.token })]) {
        const answer = await call().then(() => "it was enabled", (error: unknown) => error instanceof ConvexError ? String(error.data) : String(error));
        expect(answer).toBe(ANOTHER_ACCOUNT);
      }
      expect((await client.action(api.signInRequests.open, { previousSessionToken: sessionToken })).approvalDevices).toBe(0);
    }
    expect(await registrationOf(input.token)).toEqual(before);
    pushed = [];
    expect((await client.action(api.signInRequests.open, { previousSessionToken: input.owner.sessionToken })).approvalDevices).toBe(1);
    for (let waited = 0; waited < 20 && pushed.length === 0; waited += 1) await Bun.sleep(250);
    expect(pushed).toEqual([input.token]);
  }

  test("takes nothing from a phone in use, identified or not", async () => {
    const owner = await newAccount();
    const token = pushToken();
    await enable(owner.sessionToken, token);
    await refusedToEveryoneElse({ owner, token });
    await phone(owner.sessionToken, randomSecret());
    await refusedToEveryoneElse({ owner, token });
  }, TIMEOUT);

  test("takes nothing from a registration from before, whose phone row has no session", async () => {
    const owner = await newAccount();
    const token = pushToken();
    await importRows("approvalDevices", [{ accountId: await accountIdOf(owner.username), expoPushToken: token, label: "Pixel 10 Pro", createdAt: Date.now() - 1000 }]);
    await convex(["run", "linkedDevices:backfill", "{}"]);
    const [registration] = await registrationOf(token) as Array<{ readonly deviceId: string }>;
    expect((await devicesOf(owner.sessionToken)).find(({ deviceId }) => deviceId === registration!.deviceId)).toMatchObject({ kind: "phone", signedIn: false, remoteApproval: "on" });
    await refusedToEveryoneElse({ owner, token });
  }, TIMEOUT);

  test("takes nothing from a registration with no device; signing the phone out ends the registration, and then another account may", async () => {
    const owner = await newAccount();
    const token = pushToken();
    await importRows("approvalDevices", [{ accountId: await accountIdOf(owner.username), expoPushToken: token, label: "Pixel 10 Pro", createdAt: Date.now() - 1000 }]);
    await refusedToEveryoneElse({ owner, token });
    const phoneSession = await signIn(owner.passkey);
    const other = pushToken();
    await enable(phoneSession, other);
    await client.mutation(api.sessions.signOut, { sessionToken: phoneSession });
    expect(await registrationOf(other)).toEqual([]);
    const next = await newAccount();
    await enable(next.sessionToken, other);
    expect(await thisDevice(next.sessionToken)).toMatchObject({ remoteApproval: "on" });
    expect(await registrationOf(token)).toHaveLength(1);
  }, TIMEOUT);

  test("the account itself turns it on again from any of its sessions, and another account once it is off", async () => {
    const owner = await newAccount();
    const token = pushToken();
    await enable(owner.sessionToken, token);
    const again = await signIn(owner.passkey);
    // The phone it is on is signed in, so it is turned off there first; that call of the account needs no token.
    expect(await refusal(enable(again, token))).toContain("under another device");
    await client.mutation(api.linkedDevices.turnOffRemoteApproval, { sessionToken: again, deviceId: (await thisDevice(owner.sessionToken)).deviceId });
    await enable(again, token);
    expect(await thisDevice(again)).toMatchObject({ remoteApproval: "on" });
    const next = await newAccount();
    expect(await refusal(enable(next.sessionToken, token))).toBe(ANOTHER_ACCOUNT);
    await client.mutation(api.approvalDevices.disable, { sessionToken: again, expoPushToken: token });
    await enable(next.sessionToken, token);
    expect(await thisDevice(next.sessionToken)).toMatchObject({ remoteApproval: "on" });
  }, TIMEOUT);
});

const isLive = async (sessionToken: string) => await client.query(api.accounts.me, { sessionToken }) !== null;
const answerOf = async (request: { readonly requestId: string; readonly claimSecret: string }, key?: MachineKey) =>
  (await client.action(api.signInRequests.claim, { requestId: request.requestId, claimSecret: request.claimSecret, ...(key === undefined ? {} : { signature: await key.sign(claimMessage(request.requestId)) }) })).status;
/** How many phones a request naming this session is pushed to. */
const pushedTo = async (previousSessionToken: string) => (await client.action(api.signInRequests.open, { previousSessionToken })).approvalDevices;

/** An account with a phone, a browser and a computer signed in, each identified, and remote approval on for the phone. */
async function threeDevices() {
  const account = await newAccount();
  const phoneSecret = randomSecret();
  const phoneSession = account.sessionToken;
  await phone(phoneSession, phoneSecret);
  const token = pushToken();
  await client.mutation(api.linkedDevices.turnOnRemoteApproval, { sessionToken: phoneSession, expoPushToken: token });
  const browserSecret = randomSecret();
  const browserSession = await signIn(account.passkey);
  await checkIn({ sessionToken: browserSession, deviceSecret: browserSecret, kind: "browser", osName: "Chrome on macOS" });
  const key = await createMachineKey();
  const request = await openForMachine({ key, previousSessionToken: browserSession });
  await signIn(account.passkey, { signInRequestId: request.requestId });
  const machineSession = await claim(request, key);
  const idOf = async (sessionToken: string) => (await thisDevice(sessionToken)).deviceId;
  return {
    account, phoneSecret, phoneSession, browserSecret, browserSession, key, machineSession, token,
    ids: { phone: await idOf(phoneSession), browser: await idOf(browserSession), machine: await idOf(machineSession) },
  };
}

describe("signing a device out", () => {
  test("ends every session it holds at once and its notifications, and touches no other device or account", async () => {
    const { account, phoneSecret, phoneSession, browserSession, machineSession, ids } = await threeDevices();
    const second = await signIn(account.passkey);
    await phone(second, phoneSecret);
    expect((await thisDevice(second)).deviceId).toBe(ids.phone);
    const other = await threeDevices();
    expect(await pushedTo(browserSession)).toBe(1);

    expect(await client.mutation(api.linkedDevices.signOut, { sessionToken: browserSession, deviceId: ids.phone })).toEqual({ sessionsEnded: 2 });
    for (const sessionToken of [phoneSession, second]) {
      expect(await isLive(sessionToken)).toBe(false);
      expect(await refusal(client.mutation(api.linkedDevices.rename, { sessionToken, deviceId: ids.phone, name: "Back" }))).toContain("no live session");
      expect((await phone(sessionToken, phoneSecret)).reason).toContain("no live session");
    }
    expect(await pushedTo(browserSession)).toBe(0);
    expect((await devicesOf(browserSession)).find(({ deviceId }) => deviceId === ids.phone)).toMatchObject({ name: "Pixel 10 Pro", signedIn: false, activeNow: false, remoteApproval: "off" });
    for (const sessionToken of [browserSession, machineSession, other.phoneSession, other.browserSession, other.machineSession]) expect(await isLive(sessionToken)).toBe(true);
    expect(await pushedTo(other.browserSession)).toBe(1);

    // Signing in again takes the passkey, and the phone is the same row again.
    const again = await signIn(account.passkey);
    await phone(again, phoneSecret);
    expect(await thisDevice(again)).toMatchObject({ deviceId: ids.phone, signedIn: true, remoteApproval: "off" });
  }, TIMEOUT);

  test("the caller's own device ends with it, and signing out from that device is the same", async () => {
    const first = await threeDevices();
    expect(await client.mutation(api.linkedDevices.signOut, { sessionToken: first.machineSession, deviceId: first.ids.machine })).toEqual({ sessionsEnded: 1 });
    expect(await isLive(first.machineSession)).toBe(false);
    expect(await isLive(first.phoneSession)).toBe(true);
    const sibling = await signIn(first.account.passkey);
    await phone(sibling, first.phoneSecret);
    await client.mutation(api.sessions.signOut, { sessionToken: sibling });
    expect(await isLive(first.phoneSession)).toBe(false);
    expect(await isLive(first.browserSession)).toBe(true);
    expect(await pushedTo(first.browserSession)).toBe(0);
  }, TIMEOUT);

  test("what was approved for it and not claimed yet opens nothing, while a request approved afterwards does", async () => {
    const { account, key, browserSession, ids } = await threeDevices();
    const left = await openForMachine({ key, previousSessionToken: browserSession });
    await signIn(account.passkey, { signInRequestId: left.requestId });
    await client.mutation(api.linkedDevices.signOut, { sessionToken: browserSession, deviceId: ids.machine });
    expect(await answerOf(left, key)).toBe("gone");
    // An unnamed computer's, which is told by its last session.
    const first = await client.action(api.signInRequests.open, { previousSessionToken: browserSession });
    await signIn(account.passkey, { signInRequestId: first.requestId });
    const unnamed = await claim(first);
    const unnamedId = (await thisDevice(unnamed)).deviceId;
    const next = await client.action(api.signInRequests.open, { previousSessionToken: unnamed });
    await signIn(account.passkey, { signInRequestId: next.requestId });
    await client.mutation(api.linkedDevices.signOut, { sessionToken: browserSession, deviceId: unnamedId });
    expect(await answerOf(next)).toBe("gone");

    const after = await openForMachine({ key, previousSessionToken: browserSession });
    await signIn(account.passkey, { signInRequestId: after.requestId });
    const claimed = await answerOf(after, key);
    expect(claimed).toBe("approved");
    expect((await devicesOf(browserSession)).find(({ deviceId }) => deviceId === ids.machine)).toMatchObject({ signedIn: true });
  }, TIMEOUT);

  test("an ended session of it, expired before, names the account to no new request", async () => {
    const { account, browserSession, ids } = await threeDevices();
    const accountId = await accountIdOf(account.username);
    const expired = `jive_expired-${crypto.randomUUID()}`;
    const createdAt = Date.now() - 2 * SESSION_MS;
    await importRows("sessions", [{ accountId, tokenHash: await sha256Hex(expired), origin: "browser", createdAt, expiresAt: createdAt + SESSION_MS, deviceId: ids.machine }]);
    expect(await pushedTo(expired)).toBe(1);
    await client.mutation(api.linkedDevices.signOut, { sessionToken: browserSession, deviceId: ids.machine });
    expect(await pushedTo(expired)).toBe(0);
  }, TIMEOUT);

  test("a session of it that was not known to be its own ends when it turns out to be", async () => {
    const { account, phoneSecret, browserSession, key, ids } = await threeDevices();
    const unknown = await signIn(account.passkey);
    const first = await client.action(api.signInRequests.open, { previousSessionToken: browserSession });
    await signIn(account.passkey, { signInRequestId: first.requestId });
    const unnamed = await claim(first);
    await client.mutation(api.linkedDevices.signOut, { sessionToken: browserSession, deviceId: ids.phone });
    await client.mutation(api.linkedDevices.signOut, { sessionToken: browserSession, deviceId: ids.machine });
    expect(await isLive(unknown)).toBe(true);
    expect(await phone(unknown, phoneSecret)).toEqual({ status: "refused", reason: "The session token opens no live session. Sign in again." });
    expect(await isLive(unknown)).toBe(false);
    // So does one a machine's claim brings along.
    const bringing = await openForMachine({ key, previousSessionToken: unnamed });
    await signIn(account.passkey, { signInRequestId: bringing.requestId });
    expect((await thisDevice(await claim(bringing, key))).deviceId).toBe(ids.machine);
    expect(await isLive(unnamed)).toBe(false);
  }, TIMEOUT);
});

describe("refusing a request", () => {
  test("ends it for everyone, and the history says which device refused it", async () => {
    const { account, key, machineSession, phoneSession, ids } = await threeDevices();
    const request = await openForMachine({ key, previousSessionToken: machineSession });
    expect(await answerOf(request, key)).toBe("pending");
    await client.mutation(api.signInRequests.refuse, { sessionToken: phoneSession, requestId: request.requestId });
    expect(await answerOf(request, key)).toBe("gone");
    expect(await client.query(api.signInRequests.describe, { requestId: request.requestId })).toBeNull();
    expect(await refusal(signIn(account.passkey, { signInRequestId: request.requestId }))).toContain("expired or was already used");
    expect(await client.action(api.signInRequests.addCaller, { requestId: request.requestId, claimSecret: request.claimSecret, caller: { programs: ["zsh"] } })).toBe("gone");
    const [newest] = await historyOf(phoneSession, ids.machine);
    expect(newest).toMatchObject({ event: "request", outcome: "refused", approvedBy: { deviceId: ids.phone, name: "Pixel 10 Pro" } });
    // It stays refused in the history when it is deleted.
    await convex(["run", "signInRequests:deleteRequest", JSON.stringify({ id: request.requestId })]);
    expect((await historyOf(phoneSession, ids.machine))[0]).toMatchObject({ outcome: "refused" });
  }, TIMEOUT);

  test("another account can't, nor can anyone a request for no account or one already approved", async () => {
    const { account, key, machineSession, phoneSession } = await threeDevices();
    const stranger = await newAccount();
    const unusable = "expired or was already used";
    const request = await openForMachine({ key, previousSessionToken: machineSession });
    expect(await refusal(client.mutation(api.signInRequests.refuse, { sessionToken: stranger.sessionToken, requestId: request.requestId }))).toContain(unusable);
    expect(await answerOf(request, key)).toBe("pending");
    await signIn(account.passkey, { signInRequestId: request.requestId });
    expect(await refusal(client.mutation(api.signInRequests.refuse, { sessionToken: phoneSession, requestId: request.requestId }))).toContain(unusable);
    expect(await answerOf(request, key)).toBe("approved");
    const forNobody = await client.action(api.signInRequests.open, {});
    for (const requestId of [forNobody.requestId, request.requestId, "not-an-id"]) {
      expect(await refusal(client.mutation(api.signInRequests.refuse, { sessionToken: phoneSession, requestId }))).toContain(unusable);
    }
    expect(await answerOf(forNobody)).toBe("pending");
  }, TIMEOUT);
});

describe("remote approval", () => {
  test("is on per phone, off from any of the account's devices and on only from its own, and a request goes to every one that has it on", async () => {
    const { account, browserSession, phoneSession, machineSession, token, ids } = await threeDevices();
    const second = await signIn(account.passkey);
    await phone(second, randomSecret(), { osName: "iPhone 17" });
    const secondId = (await thisDevice(second)).deviceId;
    const stateOf = async (deviceId: string) => (await devicesOf(browserSession)).find((device) => device.deviceId === deviceId)?.remoteApproval;
    expect(await stateOf(secondId)).toBe("off");
    await client.mutation(api.linkedDevices.turnOnRemoteApproval, { sessionToken: second, expoPushToken: pushToken() });
    expect(await stateOf(secondId)).toBe("on");
    expect(await pushedTo(browserSession)).toBe(2);
    await client.mutation(api.linkedDevices.turnOffRemoteApproval, { sessionToken: browserSession, deviceId: ids.phone });
    expect({ first: await stateOf(ids.phone), second: await stateOf(secondId) }).toEqual({ first: "off", second: "on" });
    expect(await pushedTo(browserSession)).toBe(1);
    // It ends nobody's session, and only the phone itself turns it on again.
    expect(await isLive(phoneSession)).toBe(true);
    for (const sessionToken of [browserSession, machineSession]) {
      expect(await refusal(client.mutation(api.linkedDevices.turnOnRemoteApproval, { sessionToken, expoPushToken: pushToken() }))).toContain("Only the Jive app on a phone");
    }
    expect(await refusal(client.mutation(api.linkedDevices.turnOnRemoteApproval, { sessionToken: phoneSession, expoPushToken: "https://evil.example/push" }))).toContain("not an Expo push token");
    expect(await stateOf(ids.browser)).toBeUndefined();
    await client.mutation(api.linkedDevices.turnOnRemoteApproval, { sessionToken: phoneSession, expoPushToken: token });
    expect(await stateOf(ids.phone)).toBe("on");
    expect(await pushedTo(browserSession)).toBe(2);
  }, TIMEOUT);
});

describe("a push token another session of the account learned", () => {
  test("takes no registration from a phone that is signed in or identified, by a check-in or by turning approval on", async () => {
    const account = await newAccount();
    const token = pushToken();
    await client.mutation(api.approvalDevices.enable, { sessionToken: account.sessionToken, expoPushToken: token, label: "Pixel 10 Pro" });
    const phoneId = (await thisDevice(account.sessionToken)).deviceId;
    const thief = await signIn(account.passkey);
    const stillThePhones = async () => {
      expect((await devicesOf(thief)).filter(({ remoteApproval }) => remoteApproval === "on").map(({ deviceId }) => deviceId)).toEqual([phoneId]);
      for (const call of [
        () => client.mutation(api.linkedDevices.turnOnRemoteApproval, { sessionToken: thief, expoPushToken: token }),
        () => client.mutation(api.approvalDevices.enable, { sessionToken: thief, expoPushToken: token, label: "Thief" }),
      ]) {
        const answer = await call().then(() => "it was turned on", (error: unknown) => error instanceof ConvexError ? String(error.data) : String(error));
        expect(answer).toContain("under another device");
      }
      await phone(thief, randomSecretOfThief, { expoPushToken: token, osName: "Thief" });
      expect((await devicesOf(thief)).filter(({ remoteApproval }) => remoteApproval === "on").map(({ deviceId }) => deviceId)).toEqual([phoneId]);
    };
    const randomSecretOfThief = randomSecret();
    // Signed in, and nothing identifies it yet.
    await stillThePhones();
    // Identified, and signed in.
    await phone(account.sessionToken, randomSecret());
    await stillThePhones();
    // Its own phone turns it on again whenever it likes.
    await client.mutation(api.linkedDevices.turnOnRemoteApproval, { sessionToken: account.sessionToken, expoPushToken: token });
    expect(await thisDevice(account.sessionToken)).toMatchObject({ deviceId: phoneId, remoteApproval: "on" });
  }, TIMEOUT);

  test("takes none from an identified phone whose session lapsed, and may from a row nothing identifies that isn't signed in", async () => {
    const account = await newAccount();
    const accountId = await accountIdOf(account.username);
    const token = pushToken();
    const lapsed = "jive_lapsed-" + crypto.randomUUID();
    const secretHash = await sha256Hex(randomSecret());
    await importRows("linkedDevices", [{ accountId, kind: "phone", trusted: false, firstSeenAt: 1, nickname: "Lapsed", secretHash }]);
    const deviceId = await inlineQuery(`return (await ctx.db.query("linkedDevices").withIndex("by_account_and_secret_hash", (q) => q.eq("accountId", "${accountId}").eq("secretHash", "${secretHash}")).unique())._id`) as string;
    await importRows("sessions", [{ accountId, tokenHash: await sha256Hex(lapsed), origin: "browser", createdAt: Date.now() - 2 * SESSION_MS, expiresAt: Date.now() - SESSION_MS, deviceId }]);
    await importRows("approvalDevices", [{ accountId, expoPushToken: token, label: "Phone", createdAt: 1, deviceId }]);
    expect(await refusal(client.mutation(api.linkedDevices.turnOnRemoteApproval, { sessionToken: account.sessionToken, expoPushToken: token }))).toContain("under another device");
    await phone(account.sessionToken, randomSecret(), { expoPushToken: token });
    expect(await thisDevice(account.sessionToken)).toMatchObject({ remoteApproval: "off" });

    // As the backfill left a registration from before: its own phone takes it.
    const before = pushToken();
    await importRows("approvalDevices", [{ accountId, expoPushToken: before, label: "Pixel 10 Pro", createdAt: 1 }]);
    await convex(["run", "linkedDevices:backfill", "{}"]);
    await client.mutation(api.linkedDevices.turnOnRemoteApproval, { sessionToken: account.sessionToken, expoPushToken: before });
    expect(await thisDevice(account.sessionToken)).toMatchObject({ remoteApproval: "on" });
  }, TIMEOUT);
});

describe("removing a passkey", () => {
  test("a phone signed in with it, lapsed or not, gets no more requests, and its sessions name the account to none", async () => {
    const account = await newAccount();
    const accountId = await accountIdOf(account.username);
    const { options: asked } = await client.action(api.keychain.addPasskeyChallenge, { sessionToken: account.sessionToken });
    const { options: creation } = await client.action(api.keychain.authorizeAddPasskey, { sessionToken: account.sessionToken, challenge: asked.challenge, response: await account.passkey.signIn(asked) });
    const added = await createSoftwarePasskey("jive.sh");
    await client.action(api.auth.addPasskey, { sessionToken: account.sessionToken, challenge: creation.challenge, response: await added.register(creation) });
    const caller = account.sessionToken;
    const { passkeyId: goes } = (await client.query(api.keychain.list, { sessionToken: caller })).passkeys[1]!;
    const { passkeyId: stays } = (await client.query(api.keychain.list, { sessionToken: caller })).passkeys[0]!;
    const turnOn = async (sessionToken: string) => await client.mutation(api.linkedDevices.turnOnRemoteApproval, { sessionToken, expoPushToken: pushToken() });
    const going = await signIn(added);
    await turnOn(going);
    const staying = await signIn(account.passkey);
    await turnOn(staying);
    // Two phones whose sessions had ended by themselves: each still receives requests.
    const ended = Date.now() - SESSION_MS;
    const lapsed = async (passkeyId: string) => {
      const nickname = "Lapsed " + crypto.randomUUID();
      await importRows("linkedDevices", [{ accountId, kind: "phone", trusted: false, firstSeenAt: 1, nickname }]);
      const deviceId = await inlineQuery(`return (await ctx.db.query("linkedDevices").withIndex("by_account", (q) => q.eq("accountId", "${accountId}")).collect()).find(({ nickname }) => nickname === "${nickname}")._id`) as string;
      const sessionToken = `jive_lapsed-${crypto.randomUUID()}`;
      await importRows("sessions", [{ accountId, tokenHash: await sha256Hex(sessionToken), origin: "browser", createdAt: ended - SESSION_MS, expiresAt: ended, deviceId, passkeyId }]);
      await importRows("approvalDevices", [{ accountId, expoPushToken: pushToken(), label: "Phone", createdAt: 1, deviceId }]);
      return { deviceId, sessionToken };
    };
    const lapsedGoing = await lapsed(goes);
    const lapsedStaying = await lapsed(stays);
    const on = async () => (await devicesOf(caller)).filter(({ remoteApproval }) => remoteApproval === "on").map(({ deviceId }) => deviceId).sort();
    const goingId = (await thisDevice(going)).deviceId;
    const stayingId = (await thisDevice(staying)).deviceId;
    expect(await on()).toEqual([goingId, stayingId, lapsedGoing.deviceId, lapsedStaying.deviceId].sort());
    expect(await pushedTo(lapsedGoing.sessionToken)).toBe(4);

    const { options, endsSessions } = await client.action(api.keychain.removePasskeyChallenge, { sessionToken: caller, passkeyId: goes });
    expect(endsSessions).toMatchObject([{ deviceId: goingId, thisDevice: false }]);
    expect(await client.action(api.keychain.removePasskey, { sessionToken: caller, passkeyId: goes, challenge: options.challenge, response: await account.passkey.signIn(options) })).toEqual({ sessionsEnded: 1 });
    expect(await isLive(going)).toBe(false);
    expect(await isLive(staying)).toBe(true);
    expect(await on()).toEqual([stayingId, lapsedStaying.deviceId].sort());
    expect(await pushedTo(caller)).toBe(2);
    expect(await pushedTo(going)).toBe(0);
    expect(await pushedTo(lapsedGoing.sessionToken)).toBe(0);
    expect(await pushedTo(lapsedStaying.sessionToken)).toBe(2);
  }, TIMEOUT);

  test("ends a session from before that it may have opened, and says so first", async () => {
    const account = await newAccount();
    const accountId = await accountIdOf(account.username);
    const { options: asked } = await client.action(api.keychain.addPasskeyChallenge, { sessionToken: account.sessionToken });
    const { options: creation } = await client.action(api.keychain.authorizeAddPasskey, { sessionToken: account.sessionToken, challenge: asked.challenge, response: await account.passkey.signIn(asked) });
    const added = await createSoftwarePasskey("jive.sh");
    await client.action(api.auth.addPasskey, { sessionToken: account.sessionToken, challenge: creation.challenge, response: await added.register(creation) });
    const unknown = await sessionFromBefore({ accountId, createdAt: Date.now() });
    await convex(["run", "linkedDevices:backfill", "{}"]);
    const { deviceId } = await thisDevice(unknown);
    const { passkeyId } = (await client.query(api.keychain.list, { sessionToken: account.sessionToken })).passkeys[1]!;
    const { options, endsSessions } = await client.action(api.keychain.removePasskeyChallenge, { sessionToken: account.sessionToken, passkeyId });
    expect(endsSessions).toEqual([{ deviceId, thisDevice: false }]);
    await client.action(api.keychain.removePasskey, { sessionToken: account.sessionToken, passkeyId, challenge: options.challenge, response: await account.passkey.signIn(options) });
    expect(await isLive(unknown)).toBe(false);
  }, TIMEOUT);
});

describe("another account", () => {
  test("sees and changes none of the account's devices, and an unknown or signed-out session is refused", async () => {
    const account = await newAccount();
    await phone(account.sessionToken, randomSecret());
    const key = await createMachineKey();
    const request = await openForMachine({ key, previousSessionToken: account.sessionToken });
    await signIn(account.passkey, { signInRequestId: request.requestId });
    const computer = await thisDevice(await claim(request, key));
    const stranger = await newAccount();
    const signedOut = await signIn(account.passkey);
    await client.mutation(api.sessions.signOut, { sessionToken: signedOut });

    expect((await devicesOf(stranger.sessionToken)).every(({ thisDevice }) => thisDevice)).toBe(true);
    for (const { sessionToken, refused, deviceId } of [
      { sessionToken: stranger.sessionToken, refused: "That device is not one of this account's devices.", deviceId: computer.deviceId },
      { sessionToken: account.sessionToken, refused: "That device is not one of this account's devices.", deviceId: "not-an-id" },
      { sessionToken: signedOut, refused: "The session token opens no live session. Sign in again.", deviceId: computer.deviceId },
      { sessionToken: "jive_unknown", refused: "The session token opens no live session. Sign in again.", deviceId: computer.deviceId },
    ]) {
      for (const call of [
        () => client.query(api.linkedDevices.history, { sessionToken, deviceId }),
        () => client.mutation(api.linkedDevices.rename, { sessionToken, deviceId, name: "Mine now" }),
        () => client.mutation(api.linkedDevices.trust, { sessionToken, deviceId, nickname: "Mine now" }),
        () => client.mutation(api.linkedDevices.untrust, { sessionToken, deviceId }),
        () => client.mutation(api.linkedDevices.signOut, { sessionToken, deviceId }),
        () => client.mutation(api.linkedDevices.turnOffRemoteApproval, { sessionToken, deviceId }),
      ]) expect(await refusal(call())).toBe(refused);
      if (refused.startsWith("The session")) {
        expect(await refusal(client.query(api.linkedDevices.list, { sessionToken }))).toBe(refused);
        expect(await refusal(client.query(api.keychain.list, { sessionToken }))).toBe(refused);
        expect(await refusal(client.mutation(api.linkedDevices.turnOnRemoteApproval, { sessionToken, expoPushToken: pushToken() }))).toBe(refused);
        expect(await refusal(client.mutation(api.signInRequests.refuse, { sessionToken, requestId: request.requestId }))).toBe(refused);
      }
    }
    expect((await devicesOf(account.sessionToken)).find(({ deviceId }) => deviceId === computer.deviceId)).toMatchObject({ name: "Alex's MacBook Pro", trusted: false });
  }, TIMEOUT);

  test("the same secret or key in two accounts is two devices", async () => {
    const account = await newAccount();
    const stranger = await newAccount();
    const secret = randomSecret();
    await phone(account.sessionToken, secret);
    await phone(stranger.sessionToken, secret, { osName: "Theirs" });
    expect(await devicesOf(account.sessionToken)).toMatchObject([{ name: "Pixel 10 Pro" }]);
    const key = await createMachineKey();
    const mine = await sessionFromBefore({ accountId: await accountIdOf(account.username) });
    const theirs = await sessionFromBefore({ accountId: await accountIdOf(stranger.username) });
    await convex(["run", "linkedDevices:backfill", "{}"]);
    await computerCheckIn({ sessionToken: mine, key });
    await computerCheckIn({ sessionToken: theirs, key, osName: "Theirs" });
    expect((await thisDevice(mine)).deviceId).not.toBe((await thisDevice(theirs)).deviceId);
    expect(await thisDevice(mine)).toMatchObject({ name: "agenticloud" });
  }, TIMEOUT);

  test("a request the account approved for another account is in each one's history as what it was there", async () => {
    const account = await newAccount();
    const stranger = await newAccount();
    const key = await createMachineKey();
    const request = await openForMachine({ key, previousSessionToken: account.sessionToken });
    await signIn(stranger.passkey, { signInRequestId: request.requestId });
    const theirs = await thisDevice(await claim(request, key));
    expect((await historyOf(stranger.sessionToken, theirs.deviceId)).map(({ outcome }) => outcome)).toEqual(["approved"]);
    await convex(["run", "signInRequests:deleteRequest", JSON.stringify({ id: request.requestId })]);
    // The account it was for never let that machine in, so the request is under none of its devices, and it expired there.
    expect(await requestsUnderAnyDeviceOf(account.sessionToken)).toEqual([]);
    const mine = await inlineQuery("return (await ctx.db.query(\"deviceEvents\").withIndex(\"by_request\", (q) => q.eq(\"requestId\", \"" + request.requestId + "\")).collect()).map(({ accountId, outcome, deviceId, decidedBySessionId }) => ({ accountId, outcome, filed: deviceId !== undefined, decided: decidedBySessionId !== undefined })).sort((a, b) => a.outcome < b.outcome ? -1 : 1)");
    expect(mine).toEqual([
      { accountId: await accountIdOf(stranger.username), outcome: "approved", filed: true, decided: true },
      { accountId: await accountIdOf(account.username), outcome: "expired", filed: false, decided: false },
    ]);
  }, TIMEOUT);
});

describe("names and trust", () => {
  test("rename every kind of device, a blank name going back to its own; only a computer with a key is trusted", async () => {
    const account = await newAccount();
    const { sessionToken } = account;
    const unnamed = await thisDevice(sessionToken);
    await client.mutation(api.linkedDevices.rename, { sessionToken, deviceId: unnamed.deviceId, name: "  Kitchen phone " });
    expect(await thisDevice(sessionToken)).toMatchObject({ name: "Kitchen phone" });
    await phone(sessionToken, randomSecret());
    expect(await thisDevice(sessionToken)).toMatchObject({ name: "Kitchen phone", osName: "Pixel 10 Pro" });
    await client.mutation(api.linkedDevices.rename, { sessionToken, deviceId: unnamed.deviceId, name: " " });
    expect(await thisDevice(sessionToken)).toMatchObject({ name: "Pixel 10 Pro" });
    expect(await refusal(client.mutation(api.linkedDevices.trust, { sessionToken, deviceId: unnamed.deviceId, nickname: "x" }))).toContain("Only a computer");
    await client.mutation(api.linkedDevices.rename, { sessionToken, deviceId: unnamed.deviceId, name: "n".repeat(200) });
    expect((await thisDevice(sessionToken)).name).toHaveLength(80);
  }, TIMEOUT);
});

describe("what is stored and handed out", () => {
  test("no answer holds a token, a secret, a push token or a key", async () => {
    const account = await newAccount();
    const secret = randomSecret();
    const token = pushToken();
    await phone(account.sessionToken, secret);
    await client.mutation(api.approvalDevices.enable, { sessionToken: account.sessionToken, expoPushToken: token, label: "Pixel" });
    const key = await createMachineKey();
    const request = await openForMachine({ key, previousSessionToken: account.sessionToken });
    await signIn(account.passkey, { signInRequestId: request.requestId });
    const machineSession = await claim(request, key);
    const devices = await devicesOf(account.sessionToken);
    const answers = JSON.stringify([
      devices,
      await Promise.all(devices.map(({ deviceId }) => historyOf(account.sessionToken, deviceId))),
      await client.query(api.keychain.list, { sessionToken: account.sessionToken }),
      await client.query(api.approvalDevices.list, { sessionToken: account.sessionToken }),
    ]);
    for (const hidden of [secret, await sha256Hex(secret), token, key.publicKey, account.sessionToken, await sha256Hex(account.sessionToken), machineSession, request.claimSecret, account.passkey.publicKey]) {
      expect(answers).not.toContain(hidden);
    }
  }, TIMEOUT);

  test("history older than 90 days is deleted, and each outcome has its own limit, so unanswered requests push out nothing else", async () => {
    const account = await newAccount();
    const key = await createMachineKey();
    const first = await openForMachine({ key, previousSessionToken: account.sessionToken });
    await signIn(account.passkey, { signInRequestId: first.requestId });
    const machineSession = await claim(first, key);
    const { deviceId } = await thisDevice(machineSession);
    const accountId = await accountIdOf(account.username);
    const day = 24 * 60 * 60 * 1000;
    const event = (outcome: string, at: number) => ({ accountId, deviceId, at, event: "request", outcome });
    const counts = async () => await inlineQuery(`const rows = await ctx.db.query("deviceEvents").withIndex("by_device", (q) => q.eq("deviceId", "${deviceId}")).collect();
      const count = (outcome) => rows.filter((row) => row.outcome === outcome).length;
      return { signedIn: count("signedIn"), approved: count("approved"), refused: count("refused"), expired: count("expired"), pending: count("pending") }`);
    await importRows("deviceEvents", [event("expired", Date.now() - 91 * day), event("expired", Date.now() - 89 * day)]);
    await convex(["run", "linkedDevices:prune", "{}"]);
    expect(await counts()).toEqual({ signedIn: 0, approved: 1, refused: 0, expired: 1, pending: 0 });

    // Decided entries older than everything else, then more unanswered requests than a device keeps.
    await importRows("deviceEvents", [event("approved", Date.now() - 88 * day), event("refused", Date.now() - 88 * day), event("signedIn", Date.now() - 88 * day)]);
    await importRows("deviceEvents", Array.from({ length: 260 }, (_unused, index) => event("expired", Date.now() - 80 * day + index)));
    for (let opened = 0; opened < 2; opened += 1) {
      const request = await openForMachine({ key, previousSessionToken: machineSession });
      await convex(["run", "signInRequests:deleteRequest", JSON.stringify({ id: request.requestId })]);
    }
    expect(await counts()).toEqual({ signedIn: 1, approved: 2, refused: 1, expired: 50, pending: 0 });
    const shown = await historyOf(machineSession, deviceId);
    expect(shown.filter(({ outcome }) => outcome === "expired")).toHaveLength(50);
    expect(shown.filter(({ outcome }) => outcome !== "expired").map(({ outcome }) => outcome).sort()).toEqual(["approved", "approved", "refused", "signedIn"]);
    expect(shown.map(({ at }) => at)).toEqual(shown.map(({ at }) => at).sort((a, b) => b - a));
  }, TIMEOUT);

  test("history that moves to a device with its sessions is limited there too", async () => {
    const account = await newAccount();
    const accountId = await accountIdOf(account.username);
    const secret = randomSecret();
    await phone(account.sessionToken, secret);
    const { deviceId } = await thisDevice(account.sessionToken);
    const second = await signIn(account.passkey);
    const moving = (await thisDevice(second)).deviceId;
    const events = (of: string, from: number) => Array.from({ length: 40 }, (_unused, index) => ({ accountId, deviceId: of, at: from + index, event: "request", outcome: "expired" }));
    await importRows("deviceEvents", [...events(deviceId, Date.now() - 100_000), ...events(moving, Date.now() - 50_000)]);
    await phone(second, secret);
    const kept = await inlineQuery(`return (await ctx.db.query("deviceEvents").withIndex("by_device", (q) => q.eq("deviceId", "${deviceId}")).collect()).filter(({ outcome }) => outcome === "expired").length`);
    expect(kept).toBe(50);
  }, TIMEOUT);

  test("pruning reads every page, and deletes only devices nothing recognises, names or signs in", async () => {
    const account = await newAccount();
    const accountId = await accountIdOf(account.username);
    await phone(account.sessionToken, randomSecret());
    await importRows("linkedDevices", Array.from({ length: 450 }, () => ({ accountId, kind: "unknown", trusted: false, firstSeenAt: 1 })));
    await importRows("linkedDevices", [{ accountId, kind: "unknown", trusted: false, firstSeenAt: 1, nickname: "Kept" }]);
    const count = async () => await inlineQuery(`return (await ctx.db.query("linkedDevices").withIndex("by_account", (q) => q.eq("accountId", "${accountId}")).collect()).length`);
    expect(await count()).toBe(452);
    // A row's age is when it was created, so the bound is put after now for these to be old.
    await convex(["run", "linkedDevices:prune", JSON.stringify({ page: { before: Date.now() + 60_000, cursor: null } })]);
    for (let waited = 0; waited < 20 && await count() !== 2; waited += 1) await Bun.sleep(500);
    expect(await count()).toBe(2);
    expect(await isLive(account.sessionToken)).toBe(true);
  }, TIMEOUT);

  test("the deploy's backfill moves a machine from before with its name, trust and dates, and running it again changes nothing", async () => {
    const account = await newAccount();
    const accountId = await accountIdOf(account.username);
    const key = await createMachineKey();
    await importRows("machines", [{ accountId, publicKey: key.publicKey, name: "Studio Mac", trusted: true, keyStorage: "secure-enclave", osName: "Alex's MacBook Pro", lastLocation: TORONTO, firstApprovedAt: 1_790_000_000_000, lastApprovedAt: 1_795_000_000_000 }]);
    await convex(["run", "linkedDevices:backfill", "{}"]);
    const [machine] = await client.query(api.machines.list, { sessionToken: account.sessionToken });
    expect(machine).toMatchObject({ name: "Studio Mac", osName: "Alex's MacBook Pro", trusted: true, keyStorage: "secure-enclave", firstSignedInAt: 1_790_000_000_000, lastSignedInAt: 1_795_000_000_000, location: TORONTO });
    expect((await devicesOf(account.sessionToken)).find(({ deviceId }) => deviceId === machine!.machineId)).toMatchObject({ name: "Studio Mac", trusted: true, signedIn: false, activeNow: false });
    const again = JSON.parse(await convex(["run", "linkedDevices:backfill", "{}"])) as unknown;
    expect(again).toEqual({ sessions: 0, machines: 0, approvalDevices: 0 });
    // Its next request is still from a machine the account trusts under that name.
    const request = await openForMachine({ key, previousSessionToken: account.sessionToken });
    expect(await client.query(api.signInRequests.describe, { requestId: request.requestId })).toMatchObject({ machine: { name: "Studio Mac", trusted: true } });
  }, TIMEOUT);
});

describe("the keychain", () => {
  test("lists the SSH key and each passkey with its name, dates and whether this device used it; renames only the account's own", async () => {
    const account = await newAccount();
    const { sessionToken } = account;
    const listed = await client.query(api.keychain.list, { sessionToken });
    expect(listed.sshPublicKey).toBe((await client.query(api.ssh.publicKey, { sessionToken })).publicKey);
    expect(listed.passkeys).toEqual([{ passkeyId: expect.any(String) as unknown as string, addedAt: expect.any(Number) as unknown as number, lastUsedAt: expect.any(Number) as unknown as number, usedByThisDevice: true }]);
    const { options: asked } = await client.action(api.keychain.addPasskeyChallenge, { sessionToken });
    const { options } = await client.action(api.keychain.authorizeAddPasskey, { sessionToken, challenge: asked.challenge, response: await account.passkey.signIn(asked) });
    const added = await createSoftwarePasskey("jive.sh");
    await client.action(api.auth.addPasskey, { sessionToken, challenge: options.challenge, response: await added.register(options), name: " YubiKey " });
    const both = (await client.query(api.keychain.list, { sessionToken })).passkeys;
    expect(both).toMatchObject([{ usedByThisDevice: true }, { name: "YubiKey", usedByThisDevice: false }]);
    expect(both[1]).not.toHaveProperty("lastUsedAt");
    const other = await signIn(added);
    expect((await client.query(api.keychain.list, { sessionToken: other })).passkeys).toMatchObject([{ usedByThisDevice: false }, { usedByThisDevice: true, lastUsedAt: expect.any(Number) as unknown as number }]);

    const passkeyId = both[1]!.passkeyId;
    const stranger = await newAccount();
    expect(await refusal(client.mutation(api.keychain.renamePasskey, { sessionToken: stranger.sessionToken, passkeyId, name: "Mine" }))).toBe("That passkey is not one of this account's passkeys.");
    expect(await refusal(client.mutation(api.keychain.renamePasskey, { sessionToken, passkeyId: "not-an-id", name: "Mine" }))).toBe("That passkey is not one of this account's passkeys.");
    expect(await refusal(client.mutation(api.keychain.renamePasskey, { sessionToken: "jive_unknown", passkeyId, name: "Mine" }))).toContain("no live session");
    expect((await client.query(api.keychain.list, { sessionToken: stranger.sessionToken })).passkeys).toHaveLength(1);
    await client.mutation(api.keychain.renamePasskey, { sessionToken, passkeyId, name: " Desk key " });
    expect((await client.query(api.keychain.list, { sessionToken })).passkeys[1]).toMatchObject({ name: "Desk key" });
    await client.mutation(api.keychain.renamePasskey, { sessionToken, passkeyId, name: "" });
    expect((await client.query(api.keychain.list, { sessionToken })).passkeys[1]).not.toHaveProperty("name");
  }, TIMEOUT);

  test("a session from before names the passkey that opened it only when one alone could have", async () => {
    const account = await newAccount();
    const accountId = await accountIdOf(account.username);
    const one = await sessionFromBefore({ accountId, createdAt: Date.now() });
    const { options: asked } = await client.action(api.keychain.addPasskeyChallenge, { sessionToken: account.sessionToken });
    const { options } = await client.action(api.keychain.authorizeAddPasskey, { sessionToken: account.sessionToken, challenge: asked.challenge, response: await account.passkey.signIn(asked) });
    await client.action(api.auth.addPasskey, { sessionToken: account.sessionToken, challenge: options.challenge, response: await (await createSoftwarePasskey("jive.sh")).register(options) });
    const two = await sessionFromBefore({ accountId, createdAt: Date.now() });
    await convex(["run", "linkedDevices:backfill", "{}"]);
    const used = async (sessionToken: string) => (await client.query(api.keychain.list, { sessionToken })).passkeys.map(({ usedByThisDevice }) => usedByThisDevice);
    expect(await used(one)).toEqual([true, false]);
    expect(await used(two)).toEqual([false, false]);
  }, TIMEOUT);

  test("a passkey imported from skill-sync authorizes adding another", async () => {
    const passkey = await createSoftwarePasskey("jive.sh");
    await convex(["run", "seed:accountWithPasskey", JSON.stringify({ webAuthnUserId: crypto.randomUUID(), credentialId: passkey.credentialId, publicKey: passkey.publicKey, passkeyCreatedAt: 1792648583208 })]);
    const sessionToken = await signIn(passkey);
    const { options: asked } = await client.action(api.keychain.addPasskeyChallenge, { sessionToken });
    const { options } = await client.action(api.keychain.authorizeAddPasskey, { sessionToken, challenge: asked.challenge, response: await passkey.signIn(asked) });
    const added = await createSoftwarePasskey("jive.sh");
    await client.action(api.auth.addPasskey, { sessionToken, challenge: options.challenge, response: await added.register(options) });
    expect(await signIn(added)).toStartWith("jive_");
    expect(await signIn(passkey)).toStartWith("jive_");
  }, TIMEOUT);

  test("a challenge to add a passkey that no passkey authorized adds none", async () => {
    const account = await newAccount();
    const challenge = randomSecret();
    const sessionId = await inlineQuery(`return (await ctx.db.query("sessions").withIndex("by_token_hash", (q) => q.eq("tokenHash", "${await sha256Hex(account.sessionToken)}")).unique())._id`);
    await importRows("webAuthnChallenges", [{ challengeHash: await sha256Hex(challenge), purpose: "addPasskey", accountId: await accountIdOf(account.username), sessionId, expiresAt: Date.now() + 60_000 }]);
    const response = await (await createSoftwarePasskey("jive.sh")).register({ challenge, user: { id: "x" } });
    expect(await refusal(client.action(api.auth.addPasskey, { sessionToken: account.sessionToken, challenge, response }))).toBe("This passkey prompt expired. Try again.");
    expect((await client.query(api.keychain.list, { sessionToken: account.sessionToken })).passkeys).toHaveLength(1);
  }, TIMEOUT);

  test("the mutations that change passkeys check the session and the authorizing passkey themselves", async () => {
    const account = await newAccount();
    const stranger = await newAccount();
    const passkeyIdOf = async (credentialId: string) => await inlineQuery(`return (await ctx.db.query("passkeys").withIndex("by_credential_id", (q) => q.eq("credentialId", "${credentialId}")).unique())._id`) as string;
    const own = await passkeyIdOf(account.passkey.credentialId);
    const theirs = await passkeyIdOf(stranger.passkey.credentialId);
    const signedOut = await signIn(account.passkey);
    await client.mutation(api.sessions.signOut, { sessionToken: signedOut });
    const count = async () => (await client.query(api.keychain.list, { sessionToken: account.sessionToken })).passkeys.length;
    const refusedRun = async (fn: string, args: unknown) => await convex(["run", fn, JSON.stringify(args)]).then(() => "it ran", (cause: unknown) => String(cause));
    const made = { credentialId: "made-up", publicKey: "made-up" };
    expect(await refusedRun("auth:attachPasskey", { sessionToken: signedOut, authorizedBy: own, phoneLink: false, ...made })).toContain("Sign in again");
    expect(await refusedRun("auth:attachPasskey", { sessionToken: account.sessionToken, authorizedBy: theirs, phoneLink: false, ...made })).toContain("takes one this account already has");
    expect(await refusedRun("auth:attachPasskey", { sessionToken: account.sessionToken, authorizedBy: own, phoneLink: true, ...made })).toContain("takes one this account already has");
    expect(await refusedRun("keychain:storePhoneLink", { sessionToken: signedOut, passkeyId: own, claimSecretHash: "x" })).toContain("no live session");
    expect(await refusedRun("keychain:storePhoneLink", { sessionToken: account.sessionToken, passkeyId: theirs, claimSecretHash: "x" })).toContain("Use a passkey this account already has");
    expect(await refusedRun("auth:openSession", { accountId: await accountIdOf(account.username), passkeyId: theirs, tokenHash: "x" })).toContain("not registered");
    expect(await count()).toBe(1);
    // A permission runs out when its time does, not a moment later.
    const permission = { authorizedBy: own as never, until: 1000 };
    expect(addPasskeyPermission({ addsPasskey: permission }, 999)).toEqual(permission);
    expect(addPasskeyPermission({ addsPasskey: permission }, 1000)).toBeUndefined();
    expect(addPasskeyPermission({}, 0)).toBeUndefined();
  }, TIMEOUT);
});
