import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { ConvexHttpClient } from "convex/browser";
import { api } from "../convex/_generated/api";
import { claimMessage, openMessage } from "../convex/model/machineKeys";
import { machineKeyNameOf } from "../convex/model/naming";
import { toBase64Url } from "../convex/model/tokens";
import { directApproval, enableSessionAdmin, registerAccount } from "./support/accounts";
import { TEST_CONNECTION_KEY, TIMEOUT, generateGithubActionsJwks, initLocalDeployment, localSiteUrl, startDevServer, type DevServer } from "./support/localBackend";
import { createSoftwarePasskey, type SoftwarePasskey } from "./support/softwareAuthenticator";

/**
 * A machine's sign-in, inside Convex's runtime: `jive-daemon` opens a request at `POST /sign-in-requests` signed with
 * the machine's P-256 key, the push to the account's phone names the programs asking, the machine and whether the
 * account trusts it, a second program joins the same request, only a claim signed by that key gets the session, and
 * approving with "Trust this machine" names and trusts it for the next request. Pushes go to a fake Expo service.
 */

interface PushMessage {
  readonly to: string;
  readonly title: string;
  readonly body: string;
  readonly data: { readonly kind: string; readonly requestId: string };
}

let fakes: ReturnType<typeof Bun.serve>;
let pushed: Array<PushMessage> = [];
/** Each request the fake location service got: its path, and whether it carried anything beyond the address. */
const locationLookups: Array<{ readonly path: string; readonly hasBody: boolean; readonly authorization: string | null }> = [];
let devServer: DevServer | undefined;
let client: ConvexHttpClient;

beforeAll(async () => {
  fakes = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname.startsWith("/ip/")) {
        locationLookups.push({ path: url.pathname + url.search, hasBody: (await request.text()) !== "", authorization: request.headers.get("authorization") });
        // ipinfo.is's shape, with more fields than the server keeps.
        return Response.json({ city: "Toronto", region: "Ontario", country: { short_name: "CA", long_name: "Canada" }, latitude: 43.70011, longitude: -79.4163, isp: "Example ISP", zip_code: "M5V" });
      }
      if (url.pathname === "/--/api/v2/push/send" && request.method === "POST") {
        const messages = await request.json() as Array<PushMessage>;
        pushed.push(...messages);
        return Response.json({ data: messages.map(() => ({ status: "ok", id: crypto.randomUUID() })) });
      }
      return new Response("not found", { status: 404 });
    },
  });
  await initLocalDeployment({
    GITHUB_ACTIONS_JWKS: (await generateGithubActionsJwks()).jwks,
    WEBSITE_DOMAIN: "jive.sh",
    CONNECTION_KEY: TEST_CONNECTION_KEY,
    EXPO_PUSH_URL: `http://127.0.0.1:${fakes.port}/--/api/v2/push/send`,
    IP_LOCATION_URL: `http://127.0.0.1:${fakes.port}/ip`,
  });
  devServer = await startDevServer();
  client = new ConvexHttpClient(devServer.url);
}, TIMEOUT);

afterAll(async () => {
  await devServer?.stop();
  fakes?.stop(true);
});

interface MachineKey {
  readonly publicKey: string;
  sign(message: string): Promise<string>;
}

async function createMachineKey(): Promise<MachineKey> {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
  const publicKey = toBase64Url(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)));
  return {
    publicKey,
    sign: async (message) => toBase64Url(new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.privateKey, new TextEncoder().encode(message)))),
  };
}

interface Opened {
  readonly loginUrl: string;
  readonly requestId: string;
  readonly claimSecret: string;
  readonly approvalDevices: number;
}

async function openForMachine(input: {
  readonly key: MachineKey;
  readonly previousSessionToken: string;
  readonly programs: ReadonlyArray<string>;
  readonly executableNames?: ReadonlyArray<string>;
  readonly additionalCallers?: ReadonlyArray<{ readonly programs: ReadonlyArray<string>; readonly executableNames?: ReadonlyArray<string> }>;
  readonly signedAt?: number;
  readonly signWith?: MachineKey;
  readonly jiveVersion?: string;
  readonly osName?: string;
}): Promise<{ readonly status: number; readonly body: { readonly status: string; readonly request?: Opened; readonly reason?: string } }> {
  const signedAt = input.signedAt ?? Date.now();
  const signer = input.signWith ?? input.key;
  const response = await fetch(`${localSiteUrl()}/sign-in-requests`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.7, 10.0.0.1" },
    body: JSON.stringify({
      previousSessionToken: input.previousSessionToken,
      machine: { publicKey: input.key.publicKey, osName: input.osName ?? "Alex's MacBook Pro", keyStorage: "file" },
      ...(input.jiveVersion === undefined ? {} : { jiveVersion: input.jiveVersion }),
      signedAt,
      signature: await signer.sign(openMessage({ publicKey: input.key.publicKey, signedAt })),
      callers: [{ programs: input.programs, executableNames: input.executableNames }, ...(input.additionalCallers ?? [])],
    }),
  });
  return { status: response.status, body: await response.json() };
}

async function signIn(passkey: SoftwarePasskey, input: { readonly approvalLinkSecret: string; readonly signInRequestId: string; readonly trustedMachineName?: string }) {
  const { options } = await client.action(api.auth.signInOptions, {});
  const response = await passkey.signIn(options);
  return await client.action(api.auth.signIn, {
    challenge: options.challenge,
    response,
    signInRequestId: input.signInRequestId,
    approvalLinkSecret: input.approvalLinkSecret,
    ...(input.trustedMachineName === undefined ? {} : { trustedMachineName: input.trustedMachineName }),
  });
}

async function pushesOf(requestId: string): Promise<PushMessage> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const found = pushed.find((message) => message.data.requestId === requestId);
    if (found !== undefined) return found;
    await Bun.sleep(100);
  }
  throw new Error(`push of ${requestId} never arrived; pushed: ${JSON.stringify(pushed)}`);
}

async function accountWithPhone() {
  const passkey = await createSoftwarePasskey("jive.sh");
  const account = await registerAccount(client, passkey);
  const checkIn = await fetch(localSiteUrl() + "/device-check-in", {
    method: "POST",
    body: JSON.stringify({ sessionToken: account.sessionToken, kind: "phone", osName: "Pixel 10 Pro",
      deviceSecret: toBase64Url(crypto.getRandomValues(new Uint8Array(32))) }),
  });
  expect(checkIn.status).toBe(200);
  await enableSessionAdmin(client, passkey, {
    sessionToken: account.sessionToken,
    expoPushToken: "ExponentPushToken[" + crypto.randomUUID().replaceAll("-", "") + "]",
  });
  return { passkey, account };
}

describe("a machine's sign-in request", () => {
  test("names the programs, the machine and its address; a joining program shares it; only the machine's signature claims it", async () => {
    pushed = [];
    const { passkey, account } = await accountWithPhone();
    const key = await createMachineKey();
    const opened = await openForMachine({ key, previousSessionToken: account.sessionToken, programs: ["synthetic-secret"], executableNames: ["launchd", "agenticloud-connect", "jive"], jiveVersion: "0.19.0" });
    expect(opened.status).toBe(200);
    const request = opened.body.request!;
    expect(request.approvalDevices).toBe(1);

    const keyName = await machineKeyNameOf(key.publicKey);
    expect(keyName).toMatch(/^[a-z]+-[a-z]+-[a-z]+$/);
    const push = await pushesOf(request.requestId);
    expect(push.title).toBe("Approve Sign-In?");
    expect(push.data).toEqual({ kind: "signInRequest", requestId: request.requestId });
    const described = await client.query(api.signInRequests.describe, { requestId: request.requestId });
    expect(push.body.split("\n")).toEqual([
      "asked by: launchd › agenticloud-connect › jive",
      `device: Alex's MacBook Pro · key ${keyName}`,
      "trust: ⚠ Not trusted",
      "jive version: 0.19.0",
      "location (unverified): Toronto, Ontario, CA",
      "IP address (unverified): 203.0.113.7",
      `time: ${new Date(described!.requestedAt).toISOString()}`,
    ]);
    // The lookup got the address and nothing else.
    expect(locationLookups.at(-1)).toEqual({ path: "/ip/203.0.113.7", hasBody: false, authorization: null });

    expect(await client.action(api.signInRequests.addCaller, { requestId: request.requestId, claimSecret: request.claimSecret, caller: { programs: ["legacy synthetic-secret"], executableNames: ["zsh", "jive"] } })).toBe("added");
    expect(await client.action(api.signInRequests.addCaller, { requestId: request.requestId, claimSecret: "jive_claim_wrong", caller: { programs: ["intruder"] } })).toBe("gone");
    expect(await client.query(api.signInRequests.describe, { requestId: request.requestId })).toEqual({
      status: "pending",
      machine: { name: "Alex's MacBook Pro", osName: "Alex's MacBook Pro", trusted: false, keyStorage: "file", keyName },
      callers: [{ programs: ["launchd", "agenticloud-connect", "jive"] }, { programs: ["zsh", "jive"] }],
      requestedAt: expect.any(Number) as unknown as number,
      jiveVersion: "0.19.0",
      ipAddress: "203.0.113.7",
      // Only the coarse part is kept: coordinates to a tenth of a degree, no ISP or postal code.
      location: { city: "Toronto", region: "Ontario", countryCode: "CA", latitude: 43.7, longitude: -79.4 },
    });

    await signIn(passkey, { ...directApproval(request) });
    // Someone holding the claim secret but not the machine's key gets nothing.
    expect(await client.action(api.signInRequests.claim, { requestId: request.requestId, claimSecret: request.claimSecret })).toEqual({ status: "gone" });
    const other = await createMachineKey();
    expect(await client.action(api.signInRequests.claim, { requestId: request.requestId, claimSecret: request.claimSecret, signature: await other.sign(claimMessage(request.requestId)) }))
      .toEqual({ status: "gone" });
    const claimed = await client.action(api.signInRequests.claim, { requestId: request.requestId, claimSecret: request.claimSecret, signature: await key.sign(claimMessage(request.requestId)) });
    expect(claimed.status).toBe("approved");
    if (claimed.status !== "approved") throw new Error("unreachable");
    expect(await client.query(api.accounts.me, { sessionToken: claimed.sessionToken })).toMatchObject({ username: account.username });
  }, TIMEOUT);

  test("what a request says of itself stays on its own line of the notification", async () => {
    pushed = [];
    const { account } = await accountWithPhone();
    const opened = await openForMachine({ key: await createMachineKey(), previousSessionToken: account.sessionToken, programs: ["test-credential"], executableNames: ["shell\ntrust: forged", "jive"], jiveVersion: "0.19.0\nlocation: Paris", osName: "Mac\r\nlocation: Paris" });
    const { body } = await pushesOf(opened.body.request!.requestId);
    expect(body.split("\n")).toHaveLength(7);
    expect(body.split("\n")[0]).toBe("asked by: unknown › jive");
    expect(body).toContain("device: Mac location: Paris · key ");
    expect(body).toContain("jive version: 0.19.0 location: Paris");
  }, TIMEOUT);

  test("legacy command labels never reach a phone or its approval page", async () => {
    const { account } = await accountWithPhone();
    const opened = await openForMachine({ key: await createMachineKey(), previousSessionToken: account.sessionToken, programs: ["synthetic-token-only", "worker --token synthetic-secret"] });
    const requestId = opened.body.request!.requestId;
    expect((await pushesOf(requestId)).body.split("\n")[0]).toBe("asked by: unknown");
    expect((await client.query(api.signInRequests.describe, { requestId }))?.callers).toEqual([{ programs: [] }]);
  }, TIMEOUT);

  test("the push lists each nonempty sign-in chain in order on one line", async () => {
    const { account } = await accountWithPhone();
    const opened = await openForMachine({
      key: await createMachineKey(), previousSessionToken: account.sessionToken,
      programs: [], executableNames: ["launchd", "zsh", "jive"],
      additionalCallers: [
        { programs: ["synthetic-secret"] },
        { programs: [], executableNames: ["systemd", "worker"] },
        { programs: [], executableNames: ["agent"] },
      ],
    });
    const { body } = await pushesOf(opened.body.request!.requestId);
    expect(body.split("\n")).toHaveLength(7);
    expect(body.split("\n")[0]).toBe("asked by: launchd › zsh › jive / systemd › worker / agent");
  }, TIMEOUT);

  test("a long ancestry leaves the direct callers in the preview and room for the routing data", async () => {
    const { account } = await accountWithPhone();
    const ancestors = Array<string>(7).fill("架".repeat(80));
    const opened = await openForMachine({
      key: await createMachineKey(), previousSessionToken: account.sessionToken,
      programs: [], executableNames: [...ancestors, "jive"], additionalCallers: [{ programs: [], executableNames: ["synthetic-worker"] }],
    });
    const push = await pushesOf(opened.body.request!.requestId);
    expect(push.body.split("\n")[0]).toEndWith("… › jive / synthetic-worker");
    expect(new TextEncoder().encode(JSON.stringify(push)).length).toBeLessThan(4096);
  }, TIMEOUT);

  test("a request signed by another key, or signed too long ago, is refused", async () => {
    const { account } = await accountWithPhone();
    const key = await createMachineKey();
    const forged = await openForMachine({ key, previousSessionToken: account.sessionToken, programs: ["jive login"], signWith: await createMachineKey() });
    expect(forged).toEqual({ status: 403, body: { status: "refused", reason: "the request was not signed by the machine key it names" } });
    const stale = await openForMachine({ key, previousSessionToken: account.sessionToken, programs: ["jive login"], signedAt: Date.now() - 10 * 60 * 1000 });
    expect(stale.status).toBe(403);
    expect(stale.body.reason).toContain("clock");
  }, TIMEOUT);

  test("approving with Trust this machine names and trusts it on the next request; approving without it keeps the trust", async () => {
    pushed = [];
    const { passkey, account } = await accountWithPhone();
    const key = await createMachineKey();
    const first = (await openForMachine({ key, previousSessionToken: account.sessionToken, programs: ["jive login"] })).body.request!;
    await signIn(passkey, { ...directApproval(first), trustedMachineName: "Work laptop" });

    const second = (await openForMachine({ key, previousSessionToken: account.sessionToken, programs: ["jive login"] })).body.request!;
    const secondPush = await pushesOf(second.requestId);
    expect(secondPush.title).toBe("Approve Sign-In?");
    // This jive doesn't say its version.
    expect(secondPush.body).toContain("device: Work laptop · key ");
    expect(secondPush.body).toContain("trust: ✓ Trusted\njive version: unknown");
    await signIn(passkey, { ...directApproval(second) });

    const third = (await openForMachine({ key, previousSessionToken: account.sessionToken, programs: ["jive login"] })).body.request!;
    expect(await client.query(api.signInRequests.describe, { requestId: third.requestId }))
      .toMatchObject({ machine: { name: "Work laptop", osName: "Alex's MacBook Pro", trusted: true } });
  }, TIMEOUT);
});

describe("a request from jive 0.12 or older, which names no machine", () => {
  test("is pushed with what is known of it, and described with when that machine last signed in", async () => {
    pushed = [];
    const { account } = await accountWithPhone();
    const opened = await client.action(api.signInRequests.open, { previousSessionToken: account.sessionToken });
    const push = await pushesOf(opened.requestId);
    expect(push.body.split("\n").slice(0, 6)).toEqual([
      "asked by: unknown", "device: unknown", "trust: ⚠ Not trusted", "jive version: 0.12 or older",
      "location (unverified): unknown", "IP address (unverified): unknown",
    ]);
    const described = await client.query(api.signInRequests.describe, { requestId: opened.requestId });
    expect(described?.unidentifiedMachine?.previousSignInAt).toBeGreaterThan(Date.now() - 5 * 60_000);
    expect(described?.machine).toBeUndefined();
    expect(described?.jiveVersion).toBe("0.12 or older");
    expect(described?.requestedAt).toBeGreaterThan(Date.now() - 5 * 60_000);
  }, TIMEOUT);

  test("the Jive app's own request, which names no session, is not described as an unknown machine", async () => {
    const opened = await client.action(api.signInRequests.open, {});
    expect(await client.query(api.signInRequests.describe, { requestId: opened.requestId })).toEqual({ status: "pending", callers: [], requestedAt: expect.any(Number) as unknown as number });
  }, TIMEOUT);
});

describe("where a request came from", () => {
  test("a private or loopback address is never looked up", async () => {
    const { coarseLocationOf } = await import("../convex/model/ipLocation");
    // Pointed at the fake, so a lookup that did happen is counted rather than sent anywhere.
    process.env.IP_LOCATION_URL = `http://127.0.0.1:${fakes.port}/ip`;
    const before = locationLookups.length;
    for (const address of ["10.0.0.5", "192.168.1.2", "172.20.0.1", "127.0.0.1", "100.71.184.93", "::1", "fd7a:115c::1"]) {
      expect(await coarseLocationOf(address)).toBeUndefined();
    }
    expect(locationLookups.length).toBe(before);
    // And a public one is, through the same function.
    expect(await coarseLocationOf("203.0.113.9")).toEqual({ city: "Toronto", region: "Ontario", countryCode: "CA", latitude: 43.7, longitude: -79.4 });
    expect(locationLookups.length).toBe(before + 1);
    delete process.env.IP_LOCATION_URL;
  });
});

describe("the account's machines", () => {
  test("list every approved machine with its key name, trust, rough location and last sign-in; trust, rename and untrust change it", async () => {
    const { passkey, account } = await accountWithPhone();
    const sessionToken = account.sessionToken;
    expect(await client.query(api.machines.list, { sessionToken })).toEqual([]);

    const key = await createMachineKey();
    const before = Date.now();
    const first = (await openForMachine({ key, previousSessionToken: sessionToken, programs: ["jive login"] })).body.request!;
    await signIn(passkey, { ...directApproval(first) });
    // A request opened but never approved adds no machine.
    await openForMachine({ key: await createMachineKey(), previousSessionToken: sessionToken, programs: ["jive login"] });

    const listed = await client.query(api.machines.list, { sessionToken });
    expect(listed).toHaveLength(1);
    const machine = listed[0]!;
    expect(machine).toMatchObject({
      name: "Alex's MacBook Pro",
      osName: "Alex's MacBook Pro",
      keyName: await machineKeyNameOf(key.publicKey),
      trusted: false,
      keyStorage: "file",
      location: { city: "Toronto", region: "Ontario", countryCode: "CA", latitude: 43.7, longitude: -79.4 },
    });
    expect(machine.lastSignedInAt).toBeGreaterThanOrEqual(before);
    expect(machine.firstSignedInAt).toBe(machine.lastSignedInAt);

    // A blank nickname falls back to the OS name; trusting shows on the machine's next request.
    await client.mutation(api.machines.trust, { sessionToken, machineId: machine.machineId, nickname: "  " });
    expect((await client.query(api.machines.list, { sessionToken }))[0]).toMatchObject({ name: "Alex's MacBook Pro", trusted: true });
    await client.mutation(api.machines.rename, { sessionToken, machineId: machine.machineId, nickname: " Studio Mac " });
    expect((await client.query(api.machines.list, { sessionToken }))[0]).toMatchObject({ name: "Studio Mac", trusted: true });
    const next = (await openForMachine({ key, previousSessionToken: sessionToken, programs: ["jive login"] })).body.request!;
    expect(await client.query(api.signInRequests.describe, { requestId: next.requestId })).toMatchObject({ machine: { name: "Studio Mac", trusted: true } });

    // Untrusting keeps the nickname.
    await client.mutation(api.machines.untrust, { sessionToken, machineId: machine.machineId });
    expect((await client.query(api.machines.list, { sessionToken }))[0]).toMatchObject({ name: "Studio Mac", trusted: false });
    expect(await client.query(api.signInRequests.describe, { requestId: next.requestId })).toMatchObject({ machine: { name: "Studio Mac", trusted: false } });

    // A second approval moves the last sign-in, and the list puts the machine that signed in last first.
    const other = await createMachineKey();
    const fromOther = (await openForMachine({ key: other, previousSessionToken: sessionToken, programs: ["jive login"] })).body.request!;
    await signIn(passkey, { ...directApproval(fromOther), trustedMachineName: "Build box" });
    const both = await client.query(api.machines.list, { sessionToken });
    expect(both.map(({ name, trusted }) => ({ name, trusted }))).toEqual([{ name: "Build box", trusted: true }, { name: "Studio Mac", trusted: false }]);
  }, TIMEOUT);

  test("another account can neither see nor change a machine, and a dead session is refused", async () => {
    const { passkey, account } = await accountWithPhone();
    const key = await createMachineKey();
    const request = (await openForMachine({ key, previousSessionToken: account.sessionToken, programs: ["jive login"] })).body.request!;
    await signIn(passkey, { ...directApproval(request) });
    const [machine] = await client.query(api.machines.list, { sessionToken: account.sessionToken });

    const { account: stranger } = await accountWithPhone();
    expect(await client.query(api.machines.list, { sessionToken: stranger.sessionToken })).toEqual([]);
    for (const change of [
      () => client.mutation(api.machines.trust, { sessionToken: stranger.sessionToken, machineId: machine!.machineId, nickname: "Mine now" }),
      () => client.mutation(api.machines.rename, { sessionToken: stranger.sessionToken, machineId: machine!.machineId, nickname: "Mine now" }),
      () => client.mutation(api.machines.untrust, { sessionToken: stranger.sessionToken, machineId: machine!.machineId }),
      () => client.mutation(api.machines.untrust, { sessionToken: stranger.sessionToken, machineId: "not-an-id" }),
    ]) {
      await expect(change()).rejects.toThrow("That machine is not one of this account's machines.");
    }
    expect((await client.query(api.machines.list, { sessionToken: account.sessionToken }))[0]).toMatchObject({ name: "Alex's MacBook Pro", trusted: false });
    await expect(client.query(api.machines.list, { sessionToken: "jive_session_unknown" })).rejects.toThrow("The session token opens no live session. Sign in again.");
  }, TIMEOUT);
});
