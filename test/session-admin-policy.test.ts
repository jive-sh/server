import { expect, test } from "bun:test";
import { Option, Struct } from "effect";
import { convexTest } from "convex-test";
import type { Id } from "../convex/_generated/dataModel";
import { api, internal } from "../convex/_generated/api";
import { SESSION_ADMIN_REQUIRED, UPDATE_FOR_SESSIONS } from "../convex/model/sessionAdmins";
import { NOT_SIGNED_IN } from "../convex/model/sessions";
import { approveSignInRequest, UNUSABLE_SIGN_IN_REQUEST } from "../convex/model/signInRequests";
import { sha256Hex } from "../convex/model/tokens";
import schema from "../convex/schema";
import { firstOf, maybe, present, refusal } from "./support/calls";

const modules = {
  "../convex/_generated/api.js": () => import("../convex/_generated/api.js"),
  "../convex/linkedDevices.ts": () => import("../convex/linkedDevices"),
  "../convex/sessions.ts": () => import("../convex/sessions"),
  "../convex/signInRequests.ts": () => import("../convex/signInRequests"),
  "../convex/approvalDevices.ts": () => import("../convex/approvalDevices"),
};

async function fixture() {
  const t = convexTest(schema, modules);
  const refs = await t.run(async ({ db }) => {
    const now = Date.now();
    const accountId = await db.insert("accounts", { username: "owner", webAuthnUserId: "owner", createdAt: now });
    const strangerId = await db.insert("accounts", { username: "stranger", webAuthnUserId: "stranger", createdAt: now });
    const passkeyId = await db.insert("passkeys", { accountId, credentialId: "credential", publicKey: "pub", createdAt: now });
    const outsidePasskey = await db.insert("passkeys", { accountId: strangerId, credentialId: "outside", publicKey: "pub", createdAt: now });
    const add = async (id: Id<"accounts">, sessionToken: string, isAdmin: boolean) => {
      const deviceId = await db.insert("linkedDevices", {
        accountId: id,
        kind: "phone",
        trusted: false,
        firstSeenAt: now,
        lastCheckInAt: now,
        secretHash: sessionToken,
        sessionAdmin: isAdmin,
      });
      const sessionId = await db.insert("sessions", {
        accountId: id,
        deviceId,
        tokenHash: await sha256Hex(sessionToken),
        origin: "browser",
        createdAt: now,
        expiresAt: now + 60_000,
      });
      return { deviceId, sessionId, sessionToken };
    };
    const admin = await add(accountId, "admin", true);
    const member = await add(accountId, "member", false);
    const target = await add(accountId, "target", false);
    const foreign = await add(strangerId, "foreign", true);
    const requestId = await db.insert("signInRequests", {
      forAccountId: accountId,
      previousDeviceId: target.deviceId,
      claimSecretHash: "claim",
      expiresAt: now + 60_000,
    });
    return { admin, member, target, foreign, requestId, accountId, strangerId, passkeyId, outsidePasskey, now };
  });
  return { t, ...refs };
}

test("another device's admin state is never authority for the caller, and an admin is scoped to its account", async () => {
  const { t, admin, member, foreign, target, requestId, passkeyId } = await fixture();
  for (const { sessionToken, who, reason } of [
    { sessionToken: member.sessionToken, who: admin.deviceId, reason: SESSION_ADMIN_REQUIRED },
    { sessionToken: foreign.sessionToken, who: target.deviceId, reason: "That device is not one of this account's devices." },
    { sessionToken: "unknown", who: admin.deviceId, reason: NOT_SIGNED_IN },
  ]) {
    for (const fn of [api.linkedDevices.signOut, api.linkedDevices.turnOffSessionAdmin, api.linkedDevices.forget] as const) {
      expect(await refusal(t.mutation(fn, { sessionToken, deviceId: who }))).toBe(reason);
    }
  }
  expect(await refusal(t.mutation(api.linkedDevices.forget, { sessionToken: admin.sessionToken, deviceId: admin.deviceId }))).toContain("Sign out");
  expect(await refusal(t.query(internal.signInRequests.approvalSubject, { sessionToken: member.sessionToken, requestId }))).toBe(SESSION_ADMIN_REQUIRED);
  expect(
    await refusal(t.mutation(internal.signInRequests.approveFromDevice, { sessionToken: member.sessionToken, requestId, deviceId: admin.deviceId, passkeyId })),
  ).toBe(SESSION_ADMIN_REQUIRED);
  expect(await refusal(t.query(internal.signInRequests.approvalSubject, { sessionToken: foreign.sessionToken, requestId }))).toContain(
    "expired or was already used",
  );
  expect(await refusal(t.mutation(api.signInRequests.refuse, { sessionToken: member.sessionToken, requestId }))).toBe(SESSION_ADMIN_REQUIRED);
  expect(await refusal(t.query(internal.linkedDevices.sessionAdminSubject, { sessionToken: "unknown" }))).toBe(NOT_SIGNED_IN);
  expect(await refusal(t.query(internal.signInRequests.approvalSubject, { sessionToken: "unknown", requestId }))).toBe(NOT_SIGNED_IN);
  await t.run(({ db }) => db.patch(requestId, { previousDeviceId: admin.deviceId }));
  expect(await refusal(t.query(internal.signInRequests.approvalSubject, { sessionToken: admin.sessionToken, requestId }))).toBe(UNUSABLE_SIGN_IN_REQUEST);
  const shown = await t.query(api.linkedDevices.list, { sessionToken: member.sessionToken });
  expect(shown.devices).toHaveLength(3);
  expect(firstOf(shown.devices)).toMatchObject({
    deviceId: member.deviceId,
    thisDevice: true,
    sessionAdmin: false,
    sessionStartedAt: expect.any(Number),
    activeNow: true,
  });
});

test("grant and remote approval recheck the device, authority and same-account passkey when committing", async () => {
  const { t, admin, member, target, requestId, passkeyId, outsidePasskey } = await fixture();
  expect(
    await refusal(
      t.mutation(internal.linkedDevices.grantSessionAdmin, {
        sessionToken: member.sessionToken,
        deviceId: target.deviceId,
        passkeyId,
      }),
    ),
  ).toContain("prompt expired");
  expect(
    await refusal(
      t.mutation(internal.linkedDevices.grantSessionAdmin, {
        sessionToken: member.sessionToken,
        deviceId: member.deviceId,
        passkeyId: outsidePasskey,
      }),
    ),
  ).toContain("prompt expired");
  expect(
    await refusal(
      t.mutation(internal.signInRequests.approveFromDevice, {
        sessionToken: admin.sessionToken,
        deviceId: admin.deviceId,
        requestId,
        passkeyId: outsidePasskey,
      }),
    ),
  ).toContain("expired or was already used");
  expect(
    await refusal(
      t.mutation(internal.signInRequests.approveFromDevice, {
        sessionToken: admin.sessionToken,
        deviceId: member.deviceId,
        requestId,
        passkeyId,
      }),
    ),
  ).toBe(UNUSABLE_SIGN_IN_REQUEST);
  await t.mutation(api.linkedDevices.turnOffSessionAdmin, { sessionToken: admin.sessionToken, deviceId: admin.deviceId });
  expect(
    await refusal(
      t.mutation(internal.signInRequests.approveFromDevice, {
        sessionToken: admin.sessionToken,
        deviceId: admin.deviceId,
        requestId,
        passkeyId,
      }),
    ),
  ).toBe(SESSION_ADMIN_REQUIRED);
  expect(await present(t.run(({ db }) => db.get(requestId)))).not.toHaveProperty("approvedAt");
});

test("migration grants only current legacy recipients, and the last admin may sign out", async () => {
  const { t, accountId, admin, member, target, requestId, now } = await fixture();
  const expoPushToken = "ExponentPushToken[migrated]";
  await t.run(async ({ db }) => {
    // As a row was stored before the role existed.
    for (const { deviceId } of [admin, target]) await db.replace(deviceId, Struct.omit(await present(db.get(deviceId)), ["sessionAdmin"]));
    await db.insert("approvalDevices", { accountId, deviceId: admin.deviceId, expoPushToken, createdAt: now, label: "Phone" });
  });
  await t.mutation(internal.linkedDevices.migrateSessionAdmins, {});
  expect(Option.getOrThrow(Option.fromNullishOr((await present(t.run(({ db }) => db.get(admin.deviceId)))).sessionAdmin))).toBe(true);
  expect(Option.getOrThrow(Option.fromNullishOr((await present(t.run(({ db }) => db.get(target.deviceId)))).sessionAdmin))).toBe(false);
  expect((await t.query(internal.approvalDevices.pushTargets, { accountId, requestId })).expoPushTokens).toEqual([expoPushToken]);
  expect(await t.mutation(api.linkedDevices.signOut, { sessionToken: admin.sessionToken, deviceId: admin.deviceId })).toEqual({ sessionsEnded: 1 });
  await t.mutation(internal.linkedDevices.migrateSessionAdmins, {});
  expect(Option.getOrThrow(Option.fromNullishOr((await present(t.run(({ db }) => db.get(admin.deviceId)))).sessionAdmin))).toBe(false);
  expect((await t.query(internal.approvalDevices.pushTargets, { accountId, requestId })).expoPushTokens).toEqual([]);
  expect(await maybe(t.mutation(api.sessions.renew, { sessionToken: admin.sessionToken }))).toEqual(Option.none());
  expect(await t.mutation(api.linkedDevices.signOut, { sessionToken: member.sessionToken, deviceId: member.deviceId })).toEqual({ sessionsEnded: 1 });
});

test("a direct link proves its request even after the last admin signs out", async () => {
  const { t, admin, member, accountId, requestId, passkeyId } = await fixture();
  await t.run(({ db }) => db.patch(requestId, { approvalLinkHash: "link-hash" }));
  await t.mutation(api.linkedDevices.signOut, { sessionToken: admin.sessionToken, deviceId: admin.deviceId });
  const approve = (approvalLinkHash: string) =>
    t.run((ctx) =>
      approveSignInRequest(ctx, {
        requestId,
        maybeApprovalLinkHash: Option.some(approvalLinkHash),
        accountId,
        passkeyId,
        sessionId: member.sessionId,
        maybeTrustedMachineName: Option.none(),
      }),
    );
  expect(await refusal(approve("wrong-link"))).toBe(UNUSABLE_SIGN_IN_REQUEST);
  await approve("link-hash");
  expect(await refusal(approve("link-hash"))).toBe(UNUSABLE_SIGN_IN_REQUEST);
});

test("forget deletes the device and its references atomically while keeping other devices and their independent history", async () => {
  const { t, admin, target, member, accountId, requestId, now } = await fixture();
  const refs = await t.run(async ({ db }) => {
    const event = await db.insert("deviceEvents", { accountId, deviceId: target.deviceId, at: now, event: "request", outcome: "pending", requestId });
    const otherEvent = await db.insert("deviceEvents", {
      accountId,
      deviceId: member.deviceId,
      at: now,
      event: "request",
      outcome: "approved",
      decidedBySessionId: target.sessionId,
    });
    const challenge = await db.insert("webAuthnChallenges", {
      challengeHash: "prompt",
      purpose: "enableSessionAdmin",
      accountId,
      deviceId: target.deviceId,
      sessionId: target.sessionId,
      expiresAt: now + 60_000,
    });
    const registration = await db.insert("approvalDevices", {
      accountId,
      deviceId: target.deviceId,
      expoPushToken: "ExponentPushToken[forgotten]",
      label: "Phone",
      createdAt: now,
    });
    return { event, otherEvent, challenge, registration };
  });
  await t.mutation(api.linkedDevices.forget, { sessionToken: admin.sessionToken, deviceId: target.deviceId });
  const left = await t.run(async ({ db }) =>
    (await Promise.all([target.deviceId, target.sessionId, requestId, refs.event, refs.challenge, refs.registration].map((id) => maybe(db.get(id))))).filter(
      Option.isSome,
    ),
  );
  expect(left).toEqual([]);
  expect(await present(t.run(({ db }) => db.get(refs.otherEvent)))).toMatchObject({ deviceId: member.deviceId, outcome: "approved" });
  expect(await present(t.run(({ db }) => db.get(refs.otherEvent)))).not.toHaveProperty("decidedBySessionId");
  expect(await maybe(t.mutation(api.sessions.renew, { sessionToken: target.sessionToken }))).toEqual(Option.none());
});

test("all retired remote approval settings writes tell the app to update", async () => {
  const { t, member } = await fixture();
  const { sessionToken, deviceId } = member;
  const expoPushToken = "ExponentPushToken[old-client]";
  expect(await refusal(t.mutation(api.approvalDevices.enable, { sessionToken, expoPushToken, label: "Phone" }))).toBe(UPDATE_FOR_SESSIONS);
  expect(await refusal(t.mutation(api.approvalDevices.disable, { sessionToken, expoPushToken }))).toBe(UPDATE_FOR_SESSIONS);
  expect(await refusal(t.mutation(api.linkedDevices.turnOnRemoteApproval, { sessionToken, expoPushToken }))).toBe(UPDATE_FOR_SESSIONS);
  expect(await refusal(t.mutation(api.linkedDevices.turnOffRemoteApproval, { sessionToken, deviceId }))).toBe(UPDATE_FOR_SESSIONS);
});

test("a pending request stored by an old daemon cannot expose its command labels on the phone", async () => {
  const { t, requestId, accountId } = await fixture();
  await t.run(({ db }) => db.patch(requestId, { callers: [{ programs: ["fixture --password synthetic-credential"] }] }));
  const { body } = await t.query(internal.approvalDevices.pushTargets, { requestId, accountId });
  expect(body).toEndWith("asked by: unknown");
  expect(body).not.toContain("synthetic-credential");
  expect((await present(t.query(api.signInRequests.describe, { requestId }))).callers).toEqual([{ programs: [] }]);
});

test("joining a legacy request keeps only executable names in storage, the push and the page", async () => {
  const { t, requestId, accountId } = await fixture();
  const claimSecret = "synthetic-claim";
  const claimSecretHash = await sha256Hex(claimSecret);
  await t.run(({ db }) => db.patch(requestId, { claimSecretHash, callers: [{ programs: ["synthetic-secret"] }] }));
  const executableNames = ["zsh", "jive"];
  expect(
    await t.action(api.signInRequests.addCaller, {
      requestId,
      claimSecret,
      caller: { programs: ["legacy synthetic-token"], executableNames },
    }),
  ).toBe("added");
  expect(await present(t.run(async ({ db }) => Option.getOrThrow(Option.fromNullishOr((await present(db.get(requestId))).callers))))).toEqual([
    { programs: [], executableNames: [] },
    { programs: [], executableNames },
  ]);
  expect((await t.query(internal.approvalDevices.pushTargets, { requestId, accountId })).body).toEndWith("asked by: zsh › jive");
  expect((await present(t.query(api.signInRequests.describe, { requestId }))).callers).toEqual([{ programs: [] }, { programs: executableNames }]);
});
