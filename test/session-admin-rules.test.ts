import { expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { ConvexError } from "convex/values";
import { api, internal } from "../convex/_generated/api";
import { NO_LINKED_DEVICE } from "../convex/model/sessionAdmins";
import { UNUSABLE_SIGN_IN_REQUEST } from "../convex/model/signInRequests";
import { sha256Hex } from "../convex/model/tokens";
import schema from "../convex/schema";
import { present, type Row } from "./support/calls";
import { Option, Schema } from "effect";

/** What a session admin's device may decide, and which devices can hold that role or be forgotten. */

const LATER = Date.now() + 60_000;

async function setUp() {
  const t = convexTest(schema, {
    "../convex/_generated/api.js": () => import("../convex/_generated/api.js"),
    "../convex/linkedDevices.ts": () => import("../convex/linkedDevices"),
    "../convex/signInRequests.ts": () => import("../convex/signInRequests"),
  });
  const accountId = await t.run(({ db }) => db.insert("accounts", { username: "owner", webAuthnUserId: "owner", createdAt: 1 }));
  const deviceWith = <Field extends keyof Row<"linkedDevices">>(fields: Pick<Row<"linkedDevices">, Field>) =>
    t.run(({ db }) => db.insert("linkedDevices", { accountId, kind: "browser", trusted: false, firstSeenAt: 1, sessionAdmin: false, ...fields }));
  const sessionOn = async (deviceId: Awaited<ReturnType<typeof deviceWith>>) => {
    const sessionToken = crypto.randomUUID();
    const tokenHash = await sha256Hex(sessionToken);
    await t.run(({ db }) => db.insert("sessions", { accountId, tokenHash, deviceId, origin: "browser", createdAt: 1, expiresAt: LATER }));
    return sessionToken;
  };
  return { t, accountId, deviceWith, sessionOn };
}

async function refusal(call: Promise<unknown>): Promise<unknown> {
  const answer = await call.catch((cause: unknown) => cause);
  if (!(answer instanceof ConvexError)) throw new Error(`the call wasn't refused: ${String(answer)}`);
  return answer.data;
}

test("a session admin decides only a request that still waits, and a computer never its own", async () => {
  const { t, accountId, deviceWith, sessionOn } = await setUp();
  const sessionToken = await sessionOn(await deviceWith({ kind: "computer", publicKey: "own key", sessionAdmin: true }));
  const machineWith = (publicKey: string) => ({ machine: { publicKey, osName: "A computer", keyStorage: "file" } });
  const refuse = async <Field extends keyof Row<"signInRequests">>(fields: Pick<Row<"signInRequests">, Field>) => {
    const requestId = await t.run(({ db }) => db.insert("signInRequests", { claimSecretHash: "claim", forAccountId: accountId, expiresAt: LATER, ...fields }));
    await t.mutation(api.signInRequests.refuse, { sessionToken, requestId });
  };
  for (const refuseDecided of [
    () => refuse({ expiresAt: 1 }),
    () => refuse({ refusedAt: 1 }),
    () => refuse({ claimedAt: 1 }),
    () => refuse({ approvedAccountId: accountId }),
    () => refuse(machineWith("own key")),
  ])
    expect(await refusal(refuseDecided())).toBe(UNUSABLE_SIGN_IN_REQUEST);
  await refuse({});
  await refuse(machineWith("another key"));
});

test("only a device that can be recognised again asks to become a session admin", async () => {
  const { t, deviceWith, sessionOn } = await setUp();
  const subjectOn = async (deviceId: Awaited<ReturnType<typeof deviceWith>>) =>
    t.query(internal.linkedDevices.sessionAdminSubject, { sessionToken: await sessionOn(deviceId) });
  expect(await refusal(subjectOn(await deviceWith({ kind: "browser" })))).toBe(NO_LINKED_DEVICE);
  const recognised = await deviceWith({ kind: "browser", secretHash: "secret" });
  expect(await subjectOn(recognised)).toBe(recognised);
});

test("a phone that takes over its earlier registration is a session admin only if that one was", async () => {
  const { t, accountId, deviceWith, sessionOn } = await setUp();
  const isAdminAfterTaking = async (name: string, wasAdmin: boolean) => {
    const expoPushToken = `ExpoPushToken[${name}]`;
    const earlier = await deviceWith({ kind: "phone", sessionAdmin: wasAdmin });
    await t.run(({ db }) => db.insert("approvalDevices", { accountId, expoPushToken, label: "Phone", createdAt: 1, deviceId: earlier }));
    const phone = await deviceWith({ kind: "phone", secretHash: name });
    const sessionToken = await sessionOn(phone);
    expect(
      await t.mutation(internal.linkedDevices.checkIn, { sessionToken, device: { kind: "phone", secretHash: name, osName: "Phone", expoPushToken } }),
    ).toEqual({ status: "recorded" });
    const rows = await t.run(({ db }) =>
      db
        .query("approvalDevices")
        .withIndex("by_expo_push_token", (q) => q.eq("expoPushToken", expoPushToken))
        .take(64),
    );
    expect(rows.map((row) => Option.fromUndefinedOr(row.deviceId))).toEqual([Option.some(phone)]);
    return Option.contains(Option.fromUndefinedOr((await present(t.run(({ db }) => db.get(phone)))).sessionAdmin), true);
  };
  expect(await isAdminAfterTaking("off", false)).toBe(false);
  expect(await isAdminAfterTaking("on", true)).toBe(true);
});

const encodePage = Schema.encodeSync(Schema.Struct({ before: Schema.Number, cursor: Schema.OptionFromNullOr(Schema.String) }));

test("the daily cleaning forgets only a device nothing can recognise and nobody named", async () => {
  const { t, deviceWith } = await setUp();
  const kept = [
    await deviceWith({ kind: "phone", secretHash: "secret" }),
    await deviceWith({ kind: "computer", publicKey: "key" }),
    await deviceWith({ kind: "browser", nickname: "Mine" }),
  ];
  await deviceWith({ kind: "browser" });
  await t.mutation(internal.linkedDevices.prune, { page: encodePage({ before: LATER, cursor: Option.none() }) });
  expect((await t.run(({ db }) => db.query("linkedDevices").withIndex("by_creation_time").take(256))).map(({ _id }) => _id)).toEqual(kept);
});
