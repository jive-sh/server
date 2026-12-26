import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Array as Arr, Option, Schema, Struct } from "effect";
import { ConvexHttpClient } from "convex/browser";
import type { FunctionArgs } from "convex/server";
import { api } from "../convex/_generated/api";
import { claimMessage, openMessage } from "../convex/model/machineKeys";
import { machineKeyNameOf } from "../convex/model/naming";
import { toBase64Url } from "../convex/model/tokens";
import { directApproval, enableSessionAdmin, registerAccount } from "./support/accounts";
import {
  TEST_CONNECTION_KEY,
  TIMEOUT,
  generateGithubActionsJwks,
  initLocalDeployment,
  localSiteUrl,
  startDevServer,
  stopDevServers,
} from "./support/localBackend";
import { challengeIn, createSoftwarePasskey, type SoftwarePasskey } from "./support/softwareAuthenticator";
import { fieldsOf, firstOf, lastOf, present } from "./support/calls";

/**
 * A machine's sign-in, inside Convex's runtime: `jive-daemon` opens a request at `POST /sign-in-requests` signed with
 * the machine's P-256 key, the push to the account's phone names the programs asking and the machine,
 * a second program joins the same request, only a claim signed by that key gets the session, and
 * approving with "Trust this machine" names and trusts it for the next request. Pushes go to a fake Expo service.
 */

interface PushMessage {
  readonly to: string;
  readonly title: string;
  readonly body: string;
  readonly data: { readonly kind: string; readonly requestId: string };
}

let fakes: ReturnType<typeof Bun.serve>;
const pushed: Array<PushMessage> = [];
const decodeMessages = Schema.decodeUnknownSync(
  Schema.Array(
    Schema.Struct({
      to: Schema.String,
      title: Schema.String,
      body: Schema.String,
      data: Schema.Struct({ kind: Schema.String, requestId: Schema.String }),
    }),
  ),
);
/** Each request the fake location service got: its path, and whether it carried anything beyond the address. */
const locationLookups: Array<{ readonly path: string; readonly hasBody: boolean; readonly hasAuthorization: boolean }> = [];
let client: ConvexHttpClient;

beforeAll(async () => {
  fakes = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname.startsWith("/ip/")) {
        locationLookups.push({
          path: url.pathname + url.search,
          hasBody: (await request.text()) !== "",
          hasAuthorization: request.headers.has("authorization"),
        });
        // ipinfo.is's shape, with more fields than the server keeps.
        return Response.json({
          city: "Toronto",
          region: "Ontario",
          country: { short_name: "CA", long_name: "Canada" },
          latitude: 43.70011,
          longitude: -79.4163,
          isp: "Example ISP",
          zip_code: "M5V",
        });
      }
      if (url.pathname === "/--/api/v2/push/send" && request.method === "POST") {
        const messages = decodeMessages(await request.json());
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
    EXPO_PUSH_URL: `${fakes.url.origin}/--/api/v2/push/send`,
    IP_LOCATION_URL: `${fakes.url.origin}/ip`,
  });
  client = new ConvexHttpClient((await startDevServer()).url);
}, TIMEOUT);

afterAll(async () => {
  await stopDevServers();
  fakes.stop(true);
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
    sign: async (message) =>
      toBase64Url(new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.privateKey, new TextEncoder().encode(message)))),
  };
}

const decodeOpened = Schema.decodeUnknownSync(
  Schema.Struct({ loginUrl: Schema.String, requestId: Schema.String, claimSecret: Schema.String, approvalDevices: Schema.Number }),
);

/** What the daemon says of every request, which a test can change. */
interface Said {
  readonly additionalCallers: ReadonlyArray<Readonly<Record<string, unknown>>>;
  readonly signedAt: number;
  readonly signWith: MachineKey;
  readonly osName: string;
}

async function openForMachine(
  {
    key,
    previousSessionToken,
    ...said
  }: Readonly<Record<string, unknown>> & {
    readonly key: MachineKey;
    readonly previousSessionToken: string;
    readonly programs: ReadonlyArray<string>;
  },
  change = (usual: Said): Said => usual,
) {
  const { additionalCallers, signedAt, signWith, osName } = change({
    additionalCallers: [],
    signedAt: Date.now(),
    signWith: key,
    osName: "Alex's MacBook Pro",
  });
  const response = await fetch(`${localSiteUrl()}/sign-in-requests`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.7, 10.0.0.1" },
    body: JSON.stringify({
      previousSessionToken,
      machine: { publicKey: key.publicKey, osName, keyStorage: "file" },
      ...Struct.pick(said, ["jiveVersion"]),
      signedAt,
      signature: await signWith.sign(openMessage({ publicKey: key.publicKey, signedAt })),
      callers: [Struct.pick(said, ["programs", "executableNames"]), ...additionalCallers],
    }),
  });
  return { status: response.status, body: fieldsOf(await response.json()) };
}

async function signIn(passkey: SoftwarePasskey, input: Omit<FunctionArgs<typeof api.auth.signIn>, "challenge" | "response">) {
  const { options } = await client.action(api.auth.signInOptions, {});
  const response = await passkey.signIn(options);
  return await client.action(api.auth.signIn, {
    challenge: challengeIn(options),
    response,
    ...input,
  });
}

async function pushesOf(requestId: string): Promise<PushMessage> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const maybeFound = Arr.findFirst(pushed, (message) => message.data.requestId === requestId);
    if (Option.isSome(maybeFound)) return maybeFound.value;
    await Bun.sleep(100);
  }
  throw new Error(`push of ${requestId} never arrived; pushed: ${JSON.stringify(pushed)}`);
}

async function accountWithPhone() {
  const passkey = await createSoftwarePasskey("jive.sh");
  const account = await registerAccount(client, passkey);
  const checkIn = await fetch(localSiteUrl() + "/device-check-in", {
    method: "POST",
    body: JSON.stringify({
      sessionToken: account.sessionToken,
      kind: "phone",
      osName: "Pixel 10 Pro",
      deviceSecret: toBase64Url(crypto.getRandomValues(new Uint8Array(32))),
    }),
  });
  expect(checkIn.status).toBe(200);
  await enableSessionAdmin(client, passkey, {
    sessionToken: account.sessionToken,
    expoPushToken: "ExponentPushToken[" + crypto.randomUUID().replaceAll("-", "") + "]",
  });
  return { passkey, account };
}

describe("a machine's sign-in request", () => {
  test(
    "names the programs, the machine and its address; a joining program shares it; only the machine's signature claims it",
    async () => {
      pushed.length = 0;
      const { passkey, account } = await accountWithPhone();
      const key = await createMachineKey();
      const opened = await openForMachine({
        key,
        previousSessionToken: account.sessionToken,
        programs: ["synthetic-secret"],
        executableNames: ["launchd", "agenticloud-connect", "jive"],
        jiveVersion: "0.19.0",
      });
      expect(opened.status).toBe(200);
      const request = decodeOpened(opened.body["request"]);
      expect(request.approvalDevices).toBe(1);

      const keyName = await machineKeyNameOf(key.publicKey);
      expect(keyName).toMatch(/^[a-z]+-[a-z]+-[a-z]+$/);
      const push = await pushesOf(request.requestId);
      expect(push.title).toBe("Approve Sign-In?");
      expect(push.data).toEqual({ kind: "signInRequest", requestId: request.requestId });
      expect(push.body.split("\n")).toEqual([
        "jive version: 0.19.0",
        "device: Alex's MacBook Pro",
        "location: Toronto",
        "asked by: launchd › agenticloud-connect › jive",
      ]);
      // The lookup got the address and nothing else.
      expect(lastOf(locationLookups)).toEqual({ path: "/ip/203.0.113.7", hasBody: false, hasAuthorization: false });

      expect(
        await client.action(api.signInRequests.addCaller, {
          requestId: request.requestId,
          claimSecret: request.claimSecret,
          caller: { programs: ["legacy synthetic-secret"], executableNames: ["zsh", "jive"] },
        }),
      ).toBe("added");
      expect(
        await client.action(api.signInRequests.addCaller, {
          requestId: request.requestId,
          claimSecret: "jive_claim_wrong",
          caller: { programs: ["intruder"] },
        }),
      ).toBe("gone");
      expect(await present(client.query(api.signInRequests.describe, { requestId: request.requestId }))).toEqual({
        status: "pending",
        machine: { name: "Alex's MacBook Pro", osName: "Alex's MacBook Pro", trusted: false, keyStorage: "file", keyName },
        callers: [{ programs: ["launchd", "agenticloud-connect", "jive"] }, { programs: ["zsh", "jive"] }],
        requestedAt: expect.any(Number),
        jiveVersion: "0.19.0",
        ipAddress: "203.0.113.7",
        // Only the coarse part is kept: coordinates to a tenth of a degree, no ISP or postal code.
        location: { city: "Toronto", region: "Ontario", countryCode: "CA", latitude: 43.7, longitude: -79.4 },
      });

      await signIn(passkey, { ...directApproval(request) });
      // Someone holding the claim secret but not the machine's key gets nothing.
      expect(await client.action(api.signInRequests.claim, { requestId: request.requestId, claimSecret: request.claimSecret })).toEqual({ status: "gone" });
      const other = await createMachineKey();
      expect(
        await client.action(api.signInRequests.claim, {
          requestId: request.requestId,
          claimSecret: request.claimSecret,
          signature: await other.sign(claimMessage(request.requestId)),
        }),
      ).toEqual({ status: "gone" });
      const claimed = await client.action(api.signInRequests.claim, {
        requestId: request.requestId,
        claimSecret: request.claimSecret,
        signature: await key.sign(claimMessage(request.requestId)),
      });
      expect(claimed.status).toBe("approved");
      if (claimed.status !== "approved") throw new Error("unreachable");
      expect(await present(client.query(api.accounts.me, { sessionToken: claimed.sessionToken }))).toMatchObject({ username: account.username });
    },
    TIMEOUT,
  );

  test(
    "what a request says of itself stays on its own line of the notification",
    async () => {
      pushed.length = 0;
      const { account } = await accountWithPhone();
      const opened = await openForMachine(
        {
          key: await createMachineKey(),
          previousSessionToken: account.sessionToken,
          programs: ["test-credential"],
          executableNames: ["shell\ntrust: forged", "jive"],
          jiveVersion: "0.19.0\nlocation: Paris",
        },
        (usual) => ({ ...usual, osName: "Mac\r\nlocation: Paris" }),
      );
      const { body } = await pushesOf(decodeOpened(opened.body["request"]).requestId);
      expect(body).toBe("jive version: 0.19.0 location: Paris\ndevice: Mac location: Paris\nlocation: Toronto\nasked by: unknown › jive");
    },
    TIMEOUT,
  );

  test(
    "legacy command labels never reach a phone or its approval page",
    async () => {
      const { account } = await accountWithPhone();
      const opened = await openForMachine({
        key: await createMachineKey(),
        previousSessionToken: account.sessionToken,
        programs: ["synthetic-token-only", "worker --token synthetic-secret"],
      });
      const requestId = decodeOpened(opened.body["request"]).requestId;
      expect((await pushesOf(requestId)).body).toBe("jive version: unknown\ndevice: Alex's MacBook Pro\nlocation: Toronto\nasked by: unknown");
      expect((await present(client.query(api.signInRequests.describe, { requestId }))).callers).toEqual([{ programs: [] }]);
    },
    TIMEOUT,
  );

  test(
    "the push lists each nonempty sign-in chain in order on one line",
    async () => {
      const { account } = await accountWithPhone();
      const opened = await openForMachine(
        {
          key: await createMachineKey(),
          previousSessionToken: account.sessionToken,
          programs: [],
          executableNames: ["launchd", "zsh", "jive"],
        },
        (usual) => ({
          ...usual,
          additionalCallers: [
            { programs: ["synthetic-secret"] },
            { programs: [], executableNames: ["systemd", "worker"] },
            { programs: [], executableNames: ["agent"] },
          ],
        }),
      );
      const requestId = decodeOpened(opened.body["request"]).requestId;
      const { body } = await pushesOf(requestId);
      expect(body.split("\n")).toEqual([
        "jive version: unknown",
        "device: Alex's MacBook Pro",
        "location: Toronto",
        "asked by: launchd › zsh › jive / systemd › worker / agent",
      ]);
      expect((await present(client.query(api.signInRequests.describe, { requestId }))).callers).toEqual([
        { programs: ["launchd", "zsh", "jive"] },
        { programs: [] },
        { programs: ["systemd", "worker"] },
        { programs: ["agent"] },
      ]);
    },
    TIMEOUT,
  );

  test(
    "a long ancestry leaves the direct callers in the preview and room for the routing data",
    async () => {
      const { account } = await accountWithPhone();
      const ancestors = Array<string>(7).fill("架".repeat(80));
      const opened = await openForMachine(
        {
          key: await createMachineKey(),
          previousSessionToken: account.sessionToken,
          programs: [],
          executableNames: [...ancestors, "jive"],
        },
        (usual) => ({ ...usual, additionalCallers: [{ programs: [], executableNames: ["synthetic-worker"] }] }),
      );
      const push = await pushesOf(decodeOpened(opened.body["request"]).requestId);
      expect(push.body).toEndWith("… › jive / synthetic-worker");
      expect(new TextEncoder().encode(JSON.stringify(push)).length).toBeLessThan(4096);
    },
    TIMEOUT,
  );

  test(
    "a request signed by another key, or signed too long ago, is refused",
    async () => {
      const { account } = await accountWithPhone();
      const key = await createMachineKey();
      const another = await createMachineKey();
      const forged = await openForMachine({ key, previousSessionToken: account.sessionToken, programs: ["jive login"] }, (usual) => ({
        ...usual,
        signWith: another,
      }));
      expect(forged).toEqual({ status: 403, body: { status: "refused", reason: "the request was not signed by the machine key it names" } });
      const stale = await openForMachine({ key, previousSessionToken: account.sessionToken, programs: ["jive login"] }, (usual) => ({
        ...usual,
        signedAt: Date.now() - 10 * 60 * 1000,
      }));
      expect(stale.status).toBe(403);
      expect(stale.body["reason"]).toContain("clock");
    },
    TIMEOUT,
  );

  test(
    "approving with Trust this machine names and trusts it on the next request; approving without it keeps the trust",
    async () => {
      pushed.length = 0;
      const { passkey, account } = await accountWithPhone();
      const key = await createMachineKey();
      const first = decodeOpened((await openForMachine({ key, previousSessionToken: account.sessionToken, programs: ["jive login"] })).body["request"]);
      await signIn(passkey, { ...directApproval(first), trustedMachineName: "Work laptop" });

      const second = decodeOpened((await openForMachine({ key, previousSessionToken: account.sessionToken, programs: ["jive login"] })).body["request"]);
      const secondPush = await pushesOf(second.requestId);
      expect(secondPush.title).toBe("Approve Sign-In?");
      // This jive doesn't say its version.
      expect(secondPush.body).toBe("jive version: unknown\ndevice: Work laptop\nlocation: Toronto\nasked by: unknown");
      await signIn(passkey, { ...directApproval(second) });

      const third = decodeOpened((await openForMachine({ key, previousSessionToken: account.sessionToken, programs: ["jive login"] })).body["request"]);
      expect(await present(client.query(api.signInRequests.describe, { requestId: third.requestId }))).toMatchObject({
        machine: { name: "Work laptop", osName: "Alex's MacBook Pro", trusted: true },
      });
    },
    TIMEOUT,
  );
});

describe("a request from jive 0.12 or older, which names no machine", () => {
  test(
    "is pushed with what is known of it, and described with when that machine last signed in",
    async () => {
      pushed.length = 0;
      const { account } = await accountWithPhone();
      const opened = await client.action(api.signInRequests.open, { previousSessionToken: account.sessionToken });
      const push = await pushesOf(opened.requestId);
      expect(push.body).toBe("jive version: 0.12 or older\ndevice: unknown\nlocation: unknown\nasked by: unknown");
      const described = await present(client.query(api.signInRequests.describe, { requestId: opened.requestId }));
      expect(Option.getOrThrow(Option.fromNullishOr(Option.getOrThrow(Option.fromNullishOr(described.unidentifiedMachine)).previousSignInAt))).toBeGreaterThan(
        Date.now() - 5 * 60_000,
      );
      expect(Option.flatMapNullishOr(Option.fromNullishOr(described), (found) => found.machine)).toEqual(Option.none());
      expect(Option.getOrThrow(Option.fromNullishOr(described.jiveVersion))).toBe("0.12 or older");
      expect(described.requestedAt).toBeGreaterThan(Date.now() - 5 * 60_000);
    },
    TIMEOUT,
  );

  test(
    "the Jive app's own request, which names no session, is not described as an unknown machine",
    async () => {
      const opened = await client.action(api.signInRequests.open, {});
      expect<unknown>(await present(client.query(api.signInRequests.describe, { requestId: opened.requestId }))).toEqual({
        status: "pending",
        callers: [],
        requestedAt: expect.any(Number),
      });
    },
    TIMEOUT,
  );
});

describe("where a request came from", () => {
  test("a private or loopback address is never looked up", async () => {
    const { placeOfAddress } = await import("../convex/model/ipLocation");
    // Pointed at the fake, so a lookup that did happen is counted rather than sent anywhere.
    process.env["IP_LOCATION_URL"] = `${fakes.url.origin}/ip`;
    const before = locationLookups.length;
    for (const address of ["10.0.0.5", "192.168.1.2", "172.20.0.1", "127.0.0.1", "100.71.184.93", "::1", "fd7a:115c::1"]) {
      expect(await placeOfAddress(address)).toEqual(Option.none());
    }
    expect(locationLookups.length).toBe(before);
    // And a public one is, through the same function.
    expect(await placeOfAddress("203.0.113.9")).toEqual(
      Option.some({ city: "Toronto", region: "Ontario", countryCode: "CA", latitude: 43.7, longitude: -79.4 }),
    );
    expect(locationLookups.length).toBe(before + 1);
    delete process.env["IP_LOCATION_URL"];
  });
});

describe("the account's machines", () => {
  test(
    "list every approved machine with its key name, trust, rough location and last sign-in; trust, rename and untrust change it",
    async () => {
      const { passkey, account } = await accountWithPhone();
      const sessionToken = account.sessionToken;
      expect(await client.query(api.machines.list, { sessionToken })).toEqual([]);

      const key = await createMachineKey();
      const before = Date.now();
      const first = decodeOpened((await openForMachine({ key, previousSessionToken: sessionToken, programs: ["jive login"] })).body["request"]);
      await signIn(passkey, { ...directApproval(first) });
      // A request opened but never approved adds no machine.
      await openForMachine({ key: await createMachineKey(), previousSessionToken: sessionToken, programs: ["jive login"] });

      const listed = await client.query(api.machines.list, { sessionToken });
      expect(listed).toHaveLength(1);
      const machine = firstOf(listed);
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
      expect(firstOf(await client.query(api.machines.list, { sessionToken }))).toMatchObject({ name: "Alex's MacBook Pro", trusted: true });
      await client.mutation(api.machines.rename, { sessionToken, machineId: machine.machineId, nickname: " Studio Mac " });
      expect(firstOf(await client.query(api.machines.list, { sessionToken }))).toMatchObject({ name: "Studio Mac", trusted: true });
      const next = decodeOpened((await openForMachine({ key, previousSessionToken: sessionToken, programs: ["jive login"] })).body["request"]);
      expect(await present(client.query(api.signInRequests.describe, { requestId: next.requestId }))).toMatchObject({
        machine: { name: "Studio Mac", trusted: true },
      });

      // Untrusting keeps the nickname.
      await client.mutation(api.machines.untrust, { sessionToken, machineId: machine.machineId });
      expect(firstOf(await client.query(api.machines.list, { sessionToken }))).toMatchObject({ name: "Studio Mac", trusted: false });
      expect(await present(client.query(api.signInRequests.describe, { requestId: next.requestId }))).toMatchObject({
        machine: { name: "Studio Mac", trusted: false },
      });

      // A second approval moves the last sign-in, and the list puts the machine that signed in last first.
      const other = await createMachineKey();
      const fromOther = decodeOpened((await openForMachine({ key: other, previousSessionToken: sessionToken, programs: ["jive login"] })).body["request"]);
      await signIn(passkey, { ...directApproval(fromOther), trustedMachineName: "Build box" });
      const both = await client.query(api.machines.list, { sessionToken });
      expect(both.map(({ name, trusted }) => ({ name, trusted }))).toEqual([
        { name: "Build box", trusted: true },
        { name: "Studio Mac", trusted: false },
      ]);
    },
    TIMEOUT,
  );

  test(
    "another account can neither see nor change a machine, and a dead session is refused",
    async () => {
      const { passkey, account } = await accountWithPhone();
      const key = await createMachineKey();
      const request = decodeOpened((await openForMachine({ key, previousSessionToken: account.sessionToken, programs: ["jive login"] })).body["request"]);
      await signIn(passkey, { ...directApproval(request) });
      const listed = await client.query(api.machines.list, { sessionToken: account.sessionToken });
      const machine = firstOf(listed);

      const { account: stranger } = await accountWithPhone();
      expect(await client.query(api.machines.list, { sessionToken: stranger.sessionToken })).toEqual([]);
      for (const change of [
        () => client.mutation(api.machines.trust, { sessionToken: stranger.sessionToken, machineId: machine.machineId, nickname: "Mine now" }),
        () => client.mutation(api.machines.rename, { sessionToken: stranger.sessionToken, machineId: machine.machineId, nickname: "Mine now" }),
        () => client.mutation(api.machines.untrust, { sessionToken: stranger.sessionToken, machineId: machine.machineId }),
        () => client.mutation(api.machines.untrust, { sessionToken: stranger.sessionToken, machineId: "not-an-id" }),
      ]) {
        await expect(change()).rejects.toThrow("That machine is not one of this account's machines.");
      }
      expect(firstOf(await client.query(api.machines.list, { sessionToken: account.sessionToken }))).toMatchObject({
        name: "Alex's MacBook Pro",
        trusted: false,
      });
      await expect(client.query(api.machines.list, { sessionToken: "jive_session_unknown" })).rejects.toThrow(
        "The session token opens no live session. Sign in again.",
      );
    },
    TIMEOUT,
  );
});
