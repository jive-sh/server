import { expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { ConvexError } from "convex/values";
import { Array as Arr, Option } from "effect";
import type { Doc, Id } from "../convex/_generated/dataModel";
import { approvalRegistrations, registerApproval } from "../convex/model/approvalDevices";
import { forgetDevice, joinDevices } from "../convex/model/linkedDevices";
import schema from "../convex/schema";
import { present, type Row } from "./support/calls";

/** What joining, forgetting and registering a device keep, move and delete, row by row. */

const modules = { "../convex/_generated/api.js": () => import("../convex/_generated/api.js") };
const LATER = Date.now() + 60_000;
const TOKEN = "ExponentPushToken[one]";

async function twoAccounts() {
  const t = convexTest(schema, modules);
  const ids = await t.run(async ({ db }) => ({
    owner: await db.insert("accounts", { username: "owner", webAuthnUserId: "owner", createdAt: 1 }),
    other: await db.insert("accounts", { username: "other", webAuthnUserId: "other", createdAt: 1 }),
  }));
  /** Adds a device and answers its row as stored. */
  const deviceOf = <Field extends keyof Row<"linkedDevices">>(accountId: Id<"accounts">, fields: Pick<Row<"linkedDevices">, Field>) =>
    t.run(async ({ db }) => {
      const deviceId = await db.insert("linkedDevices", { accountId, kind: "phone", trusted: false, firstSeenAt: 1, ...fields });
      return await present(db.get(deviceId));
    });
  const sessionOn = <Field extends keyof Row<"sessions">>(device: Doc<"linkedDevices">, fields: Pick<Row<"sessions">, Field>) =>
    t.run(async ({ db }) => {
      const sessionId = await db.insert("sessions", {
        accountId: device.accountId,
        deviceId: device._id,
        tokenHash: crypto.randomUUID(),
        origin: "browser",
        createdAt: 1,
        expiresAt: LATER,
        ...fields,
      });
      return await present(db.get(sessionId));
    });
  return { t, deviceOf, sessionOn, ...ids };
}

test("a device joined to the one it turned out to be keeps the later sign-out, the name already given, and a session's earlier end", async () => {
  const { t, owner, deviceOf, sessionOn } = await twoAccounts();
  const into = await deviceOf(owner, { secretHash: "known", nickname: "Mine", signedOutAt: 100 });
  const from = await deviceOf(owner, { nickname: "Theirs", signedOutAt: 200, phoneLinkedAt: 7 });
  const ended = await sessionOn(from, { createdAt: 50, revokedAt: 60 });
  await t.run(({ db }) => joinDevices(db, { from, into }));
  const rows = await t.run(async ({ db }) => ({
    devices: await db.query("linkedDevices").withIndex("by_creation_time").take(256),
    sessions: await db.query("sessions").withIndex("by_creation_time").take(256),
  }));
  expect(rows.devices).toEqual([expect.objectContaining({ _id: into._id, nickname: "Mine", signedOutAt: 200, phoneLinkedAt: 7 })]);
  expect(rows.sessions).toEqual([{ ...ended, deviceId: into._id }]);
});

test("an older app's admin keeps its row and its registration when it is joined, until its phone checks in", async () => {
  const { t, owner, deviceOf } = await twoAccounts();
  const into = await deviceOf(owner, { secretHash: "known" });
  const from = await deviceOf(owner, { sessionAdmin: true });
  await t.run(({ db }) => db.insert("approvalDevices", { accountId: owner, deviceId: from._id, expoPushToken: TOKEN, label: "Phone", createdAt: 1 }));
  await t.run(({ db }) => joinDevices(db, { from, into }));
  const rows = await t.run(async ({ db }) => ({
    devices: await db.query("linkedDevices").withIndex("by_creation_time").take(256),
    approvals: await db.query("approvalDevices").withIndex("by_creation_time").take(256),
  }));
  expect(rows.devices.map(({ _id }) => _id)).toContain(from._id);
  expect(rows.approvals).toEqual([expect.objectContaining({ deviceId: from._id })]);
});

test("forgetting a computer deletes its own account's requests, and keeps each one another account approved", async () => {
  const { t, owner, other, deviceOf } = await twoAccounts();
  const device = await deviceOf(owner, { kind: "computer", publicKey: "key" });
  const machine = { publicKey: "key", osName: "Mac", keyStorage: "file" };
  const request = { claimSecretHash: "claim", expiresAt: LATER };
  const ids = await t.run(async ({ db }) => {
    const inHistory = await db.insert("signInRequests", { ...request, forAccountId: owner, approvedAccountId: other });
    await db.insert("deviceEvents", { accountId: owner, deviceId: device._id, at: 1, event: "request", outcome: "pending", requestId: inHistory });
    return {
      waiting: await db.insert("signInRequests", { ...request, forAccountId: owner, machine }),
      kept: [
        inHistory,
        await db.insert("signInRequests", { ...request, forAccountId: owner, machine, approvedAccountId: other }),
        await db.insert("signInRequests", { ...request, previousDeviceId: device._id, previousSignInAt: 1, approvedAccountId: other }),
      ],
    };
  });
  await t.run(({ db }) => forgetDevice(db, device));
  const left = await t.run(({ db }) => db.query("signInRequests").withIndex("by_creation_time").take(256));
  expect(new Set(left.map(({ _id }) => _id))).toEqual(new Set(ids.kept));
  for (const row of left) {
    expect(row).not.toHaveProperty("previousDeviceId");
    expect(row).not.toHaveProperty("previousSignInAt");
  }
});

test("forgetting a device deletes each of its sessions' exact ends with the session, and keeps another device's", async () => {
  const { t, owner, deviceOf, sessionOn } = await twoAccounts();
  const forgotten = await sessionOn(await deviceOf(owner, { kind: "computer", publicKey: "key" }), {});
  const kept = await sessionOn(await deviceOf(owner, {}), {});
  const keptEnd = await t.run(async ({ db }) => {
    await db.insert("sessionEnds", { sessionId: forgotten._id, expiresAt: LATER + 1 });
    return await db.insert("sessionEnds", { sessionId: kept._id, expiresAt: LATER + 1 });
  });
  await t.run(async ({ db }) => forgetDevice(db, await present(db.get(Option.getOrThrow(Option.fromUndefinedOr(forgotten.deviceId))))));
  expect((await t.run(({ db }) => db.query("sessionEnds").withIndex("by_creation_time").take(256))).map(({ _id }) => _id)).toEqual([keptEnd]);
});

test("only a phone registers a push token, and a device it moves away from is no session admin any more", async () => {
  const { t, owner, deviceOf, sessionOn } = await twoAccounts();
  const registerOn = (session: Doc<"sessions">) => t.run(({ db }) => registerApproval(db, { session, expoPushToken: TOKEN, label: "Phone" }));
  const computer = await sessionOn(await deviceOf(owner, { kind: "computer", publicKey: "key" }), {});
  const refused = await registerOn(computer).then(
    () => "registered",
    (cause: unknown) => (cause instanceof ConvexError ? cause.data : cause),
  );
  expect(refused).toContain("Only the Jive app on a phone");
  const before = await deviceOf(owner, { sessionAdmin: true });
  await t.run(({ db }) => db.insert("approvalDevices", { accountId: owner, deviceId: before._id, expoPushToken: TOKEN, label: "Phone", createdAt: 1 }));
  const phone = await deviceOf(owner, { secretHash: "phone", sessionAdmin: true });
  await registerOn(await sessionOn(phone, {}));
  const devices = await t.run(({ db }) => db.query("linkedDevices").withIndex("by_creation_time").take(256));
  expect(devices.filter((device) => Option.contains(Option.fromUndefinedOr(device.sessionAdmin), true)).map(({ _id }) => _id)).toEqual([phone._id]);
});

test("a request is pushed only to the account's own devices that are session admins", async () => {
  const { t, owner, other, deviceOf } = await twoAccounts();
  const devices = [
    { device: await deviceOf(owner, { sessionAdmin: true }), token: "admin" },
    { device: await deviceOf(owner, { sessionAdmin: false }), token: "plain" },
    { device: await deviceOf(other, { sessionAdmin: true }), token: "others" },
  ];
  await t.run(async ({ db }) => {
    for (const { device, token } of devices)
      await db.insert("approvalDevices", { accountId: owner, deviceId: device._id, expoPushToken: token, label: "Phone", createdAt: 1 });
  });
  expect((await t.run(({ db }) => approvalRegistrations(db, owner))).map(({ expoPushToken }) => expoPushToken)).toEqual(["admin"]);
});

test("a phone's push token stays with a device that is signed in, even one nothing identifies, and registers again on its own device", async () => {
  const { t, owner, deviceOf, sessionOn } = await twoAccounts();
  const holder = await deviceOf(owner, { sessionAdmin: true });
  const holding = await sessionOn(holder, {});
  const asking = await sessionOn(await deviceOf(owner, { secretHash: "asking" }), {});
  const registerOn = (session: Doc<"sessions">) => t.run(({ db }) => registerApproval(db, { session, expoPushToken: TOKEN, label: "Phone" }));
  await registerOn(holding);
  const refused = await registerOn(asking).then(
    () => "registered",
    (cause: unknown) => (cause instanceof ConvexError ? cause.data : cause),
  );
  expect(refused).toContain("under another device");
  await registerOn(holding);
  const rows = await t.run(async ({ db }) => ({
    approvals: await db.query("approvalDevices").withIndex("by_creation_time").take(256),
    devices: await db.query("linkedDevices").withIndex("by_creation_time").take(256),
  }));
  expect(rows.approvals).toEqual([expect.objectContaining({ deviceId: holder._id })]);
  expect(Arr.findFirst(rows.devices, ({ _id }) => _id === holder._id)).toEqual(Option.some(holder));
});
