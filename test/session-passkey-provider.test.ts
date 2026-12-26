import { afterEach, expect, setSystemTime, test } from "bun:test";
import { convexTest } from "convex-test";
import { ConvexError } from "convex/values";
import type { Id } from "../convex/_generated/dataModel";
import { api } from "../convex/_generated/api";
import { NOT_SIGNED_IN, SESSION_MS } from "../convex/model/sessions";
import { sha256Hex } from "../convex/model/tokens";
import schema from "../convex/schema";

const modules = {
  "../convex/_generated/api.js": () => import("../convex/_generated/api.js"),
  "../convex/linkedDevices.ts": () => import("../convex/linkedDevices"),
  "../convex/sessions.ts": () => import("../convex/sessions"),
};

const T0 = Date.UTC(2026, 11, 1);
const HOUR = 60 * 60 * 1000;

afterEach(() => {
  setSystemTime();
});

async function refusal(call: Promise<unknown>) {
  const result = await call.catch((error: unknown) => error);
  expect(result).toBeInstanceOf(ConvexError);
  return (result as ConvexError<string>).data;
}

async function fixture() {
  const t = convexTest(schema, modules);
  const refs = await t.run(async ({ db }) => {
    const ownerId = await db.insert("accounts", { username: "owner", webAuthnUserId: "owner", createdAt: T0 });
    const otherId = await db.insert("accounts", { username: "other", webAuthnUserId: "other", createdAt: T0 });
    const orgId = await db.insert("organizations", { name: "acme" });
    const repoId = await db.insert("codeRepositories", {
      organizationId: orgId,
      repositoryId: "1",
      repositoryOwnerId: "2",
      owner: "acme",
      name: "app",
    });

    const addSession = async (input: {
      readonly accountId: Id<"accounts">;
      readonly sessionToken: string;
      readonly device?: { readonly kind: "phone" | "browser" | "computer" | "unknown"; readonly osName?: string; readonly nickname?: string };
      readonly expiresAt?: number;
      readonly revokedAt?: number;
    }) => {
      const deviceId = input.device === undefined ? undefined : await db.insert("linkedDevices", {
        accountId: input.accountId,
        kind: input.device.kind,
        ...(input.device.osName === undefined ? {} : { osName: input.device.osName }),
        ...(input.device.nickname === undefined ? {} : { nickname: input.device.nickname }),
        trusted: false,
        firstSeenAt: T0,
        lastCheckInAt: T0,
        secretHash: `secret-${input.sessionToken}`,
      });
      const sessionId = await db.insert("sessions", {
        accountId: input.accountId,
        ...(deviceId === undefined ? {} : { deviceId }),
        tokenHash: await sha256Hex(input.sessionToken),
        origin: "browser",
        createdAt: T0,
        expiresAt: input.expiresAt ?? T0 + SESSION_MS,
        ...(input.revokedAt === undefined ? {} : { revokedAt: input.revokedAt }),
      });
      return { sessionId, deviceId, sessionToken: input.sessionToken };
    };

    const phone = await addSession({
      accountId: ownerId,
      sessionToken: "owner-phone",
      device: { kind: "phone", osName: "Pixel 10 Pro", nickname: "Alex's Phone" },
    });
    const browser = await addSession({
      accountId: ownerId,
      sessionToken: "owner-browser",
      device: { kind: "browser", osName: "Chrome on macOS" },
    });
    const secondPhone = await addSession({
      accountId: ownerId,
      sessionToken: "owner-iphone",
      device: { kind: "phone", osName: "iPhone 16" },
    });
    const stranger = await addSession({
      accountId: otherId,
      sessionToken: "stranger-phone",
      device: { kind: "phone", osName: "Stranger Phone" },
    });
    const expired = await addSession({
      accountId: ownerId,
      sessionToken: "owner-expired",
      expiresAt: T0 - 1,
    });
    const revoked = await addSession({
      accountId: ownerId,
      sessionToken: "owner-revoked",
      revokedAt: T0,
    });
    await db.insert("pipelineSessions", {
      codeRepositoryId: repoId,
      tokenHash: await sha256Hex("pipeline-token"),
      repository: { owner: "acme", name: "app" },
      environment: "latest",
      workflowFile: "pipeline.yml",
      createdAt: T0,
      expiresAt: T0 + HOUR,
    });

    return { ownerId, otherId, phone, browser, secondPhone, stranger, expired, revoked };
  });
  return {
    t,
    ...refs,
    sessionOf: (id: Id<"sessions">) => t.run(({ db }) => db.get(id)),
  };
}

test("reporting true and false updates only the caller's session, extends expiry, and surfaces in queries", async () => {
  setSystemTime(T0);
  const { t, phone, browser, sessionOf } = await fixture();

  // Before any report, passkeyProviders is empty, linkedDevices:list omits the fields, and queries do not extend expiry.
  setSystemTime(T0 + HOUR);
  expect(await t.query(api.sessions.passkeyProviders, { sessionToken: browser.sessionToken })).toEqual([]);
  const beforeDevices = (await t.query(api.linkedDevices.list, { sessionToken: browser.sessionToken })).devices;
  for (const device of beforeDevices) {
    expect("passkeyProviderEnabled" in device).toBe(false);
    expect("passkeyProviderUpdatedAt" in device).toBe(false);
  }
  expect((await sessionOf(browser.sessionId))?.expiresAt).toBe(T0 + SESSION_MS);

  // Native phone reports passkey provider enabled.
  setSystemTime(T0 + 2 * HOUR);
  const enabledReport = await t.mutation(api.sessions.reportPasskeyProvider, {
    sessionToken: phone.sessionToken,
    enabled: true,
  });
  expect(enabledReport.passkeyProviderEnabled).toBe(true);
  expect(enabledReport.passkeyProviderUpdatedAt).toBeGreaterThanOrEqual(T0 + 2 * HOUR);
  expect(enabledReport.passkeyProviderUpdatedAt).toBeLessThan(T0 + 2 * HOUR + 1000);
  const enabledAt = enabledReport.passkeyProviderUpdatedAt;

  // Only the caller's session row is patched and extended.
  const phoneRow = await sessionOf(phone.sessionId);
  const browserRow = await sessionOf(browser.sessionId);
  expect(phoneRow?.passkeyProviderEnabled).toBe(true);
  expect(phoneRow?.passkeyProviderUpdatedAt).toBe(enabledAt);
  expect(phoneRow?.expiresAt).toBeGreaterThanOrEqual(enabledAt + SESSION_MS);
  expect(phoneRow?.expiresAt).toBeLessThan(enabledAt + SESSION_MS + 1000);
  expect(browserRow?.passkeyProviderEnabled).toBeUndefined();
  expect(browserRow?.passkeyProviderUpdatedAt).toBeUndefined();
  expect(browserRow?.expiresAt).toBe(T0 + SESSION_MS);

  // Web session observes the ready device in both sessions:passkeyProviders and linkedDevices:list.
  expect(await t.query(api.sessions.passkeyProviders, { sessionToken: browser.sessionToken })).toEqual([
    {
      sessionId: phone.sessionId,
      deviceId: phone.deviceId,
      name: "Alex's Phone",
      osName: "Pixel 10 Pro",
      kind: "phone",
      thisSession: false,
      thisDevice: false,
      passkeyProviderEnabled: true,
      passkeyProviderUpdatedAt: enabledAt,
    },
  ]);
  expect(await t.query(api.sessions.passkeyProviders, { sessionToken: phone.sessionToken })).toEqual([
    {
      sessionId: phone.sessionId,
      deviceId: phone.deviceId,
      name: "Alex's Phone",
      osName: "Pixel 10 Pro",
      kind: "phone",
      thisSession: true,
      thisDevice: true,
      passkeyProviderEnabled: true,
      passkeyProviderUpdatedAt: enabledAt,
    },
  ]);

  const devicesAfterEnable = (await t.query(api.linkedDevices.list, { sessionToken: browser.sessionToken })).devices;
  const listedPhone = devicesAfterEnable.find((device) => device.deviceId === phone.deviceId);
  const listedBrowser = devicesAfterEnable.find((device) => device.deviceId === browser.deviceId);
  expect(listedPhone).toMatchObject({
    deviceId: phone.deviceId,
    name: "Alex's Phone",
    passkeyProviderEnabled: true,
    passkeyProviderUpdatedAt: enabledAt,
  });
  expect(listedBrowser).toBeDefined();
  expect("passkeyProviderEnabled" in listedBrowser!).toBe(false);
  expect("passkeyProviderUpdatedAt" in listedBrowser!).toBe(false);

  // Native phone reports passkey provider disabled.
  setSystemTime(T0 + 3 * HOUR);
  const disabledReport = await t.mutation(api.sessions.reportPasskeyProvider, {
    sessionToken: phone.sessionToken,
    enabled: false,
  });
  expect(disabledReport.passkeyProviderEnabled).toBe(false);
  expect(disabledReport.passkeyProviderUpdatedAt).toBeGreaterThanOrEqual(T0 + 3 * HOUR);
  expect(disabledReport.passkeyProviderUpdatedAt).toBeLessThan(T0 + 3 * HOUR + 1000);
  const disabledAt = disabledReport.passkeyProviderUpdatedAt;
  expect((await sessionOf(phone.sessionId))?.expiresAt).toBeGreaterThanOrEqual(disabledAt + SESSION_MS);
  expect((await sessionOf(phone.sessionId))?.expiresAt).toBeLessThan(disabledAt + SESSION_MS + 1000);
  expect(await t.query(api.sessions.passkeyProviders, { sessionToken: browser.sessionToken })).toEqual([]);
  const phoneAfterDisable = (await t.query(api.linkedDevices.list, { sessionToken: browser.sessionToken })).devices
    .find((device) => device.deviceId === phone.deviceId);
  expect(phoneAfterDisable).toMatchObject({
    passkeyProviderEnabled: false,
    passkeyProviderUpdatedAt: disabledAt,
  });
});

test("multiple ready devices sort current device first then newest report, and latest live report wins per device", async () => {
  setSystemTime(T0);
  const { t, ownerId, phone, secondPhone, browser } = await fixture();

  setSystemTime(T0 + HOUR);
  await t.mutation(api.sessions.reportPasskeyProvider, { sessionToken: phone.sessionToken, enabled: true });

  setSystemTime(T0 + 2 * HOUR);
  await t.mutation(api.sessions.reportPasskeyProvider, { sessionToken: secondPhone.sessionToken, enabled: true });

  const fromBrowser = await t.query(api.sessions.passkeyProviders, { sessionToken: browser.sessionToken });
  expect(fromBrowser.map((entry) => entry.name)).toEqual(["iPhone 16", "Alex's Phone"]);

  const fromFirstPhone = await t.query(api.sessions.passkeyProviders, { sessionToken: phone.sessionToken });
  expect(fromFirstPhone.map((entry) => ({ name: entry.name, thisDevice: entry.thisDevice }))).toEqual([
    { name: "Alex's Phone", thisDevice: true },
    { name: "iPhone 16", thisDevice: false },
  ]);

  // A second live session on the same device reporting false later supersedes the older report in linkedDevices:list.
  const newerPhoneToken = "owner-phone-newer";
  await t.run(async ({ db }) => {
    await db.insert("sessions", {
      accountId: ownerId,
      deviceId: phone.deviceId,
      tokenHash: await sha256Hex(newerPhoneToken),
      origin: "browser",
      createdAt: T0 + 3 * HOUR,
      expiresAt: T0 + 3 * HOUR + SESSION_MS,
    });
  });
  setSystemTime(T0 + 3 * HOUR);
  const newerReport = await t.mutation(api.sessions.reportPasskeyProvider, { sessionToken: newerPhoneToken, enabled: false });
  const listedPhone = (await t.query(api.linkedDevices.list, { sessionToken: browser.sessionToken })).devices
    .find((device) => device.deviceId === phone.deviceId);
  expect(listedPhone).toMatchObject({
    passkeyProviderEnabled: false,
    passkeyProviderUpdatedAt: newerReport.passkeyProviderUpdatedAt,
  });
});

test("signed-out and expired sessions leave passkeyProviders and stop surfacing on linkedDevices:list", async () => {
  setSystemTime(T0);
  const { t, phone, secondPhone, browser } = await fixture();

  setSystemTime(T0 + HOUR);
  await t.mutation(api.sessions.reportPasskeyProvider, { sessionToken: phone.sessionToken, enabled: true });
  await t.mutation(api.sessions.reportPasskeyProvider, { sessionToken: secondPhone.sessionToken, enabled: true });

  // Signing out the first phone removes it immediately.
  await t.mutation(api.sessions.signOut, { sessionToken: phone.sessionToken });
  expect((await t.query(api.sessions.passkeyProviders, { sessionToken: browser.sessionToken })).map((entry) => entry.deviceId))
    .toEqual([secondPhone.deviceId]);
  const signedOutPhone = (await t.query(api.linkedDevices.list, { sessionToken: browser.sessionToken })).devices
    .find((device) => device.deviceId === phone.deviceId);
  expect(signedOutPhone?.signedIn).toBe(false);
  expect("passkeyProviderEnabled" in signedOutPhone!).toBe(false);
  expect("passkeyProviderUpdatedAt" in signedOutPhone!).toBe(false);

  // Renew browser past secondPhone's expiry, then advance time so secondPhone expires.
  setSystemTime(T0 + 12 * HOUR);
  await t.mutation(api.sessions.renew, { sessionToken: browser.sessionToken });
  setSystemTime(T0 + HOUR + SESSION_MS + 1000);
  expect(await t.query(api.sessions.passkeyProviders, { sessionToken: browser.sessionToken })).toEqual([]);
  const expiredPhone = (await t.query(api.linkedDevices.list, { sessionToken: browser.sessionToken })).devices
    .find((device) => device.deviceId === secondPhone.deviceId);
  expect(expiredPhone?.signedIn).toBe(false);
  expect("passkeyProviderEnabled" in expiredPhone!).toBe(false);
  expect("passkeyProviderUpdatedAt" in expiredPhone!).toBe(false);
});

test("invalid, expired, signed-out, pipeline, orphaned, and other-account sessions are refused or isolated", async () => {
  setSystemTime(T0);
  const { t, ownerId, phone, browser, stranger, expired, revoked, sessionOf } = await fixture();

  await t.mutation(api.sessions.reportPasskeyProvider, { sessionToken: phone.sessionToken, enabled: true });

  // Stranger account cannot read owner's passkey provider sessions or mutate them.
  expect(await t.query(api.sessions.passkeyProviders, { sessionToken: stranger.sessionToken })).toEqual([]);
  await expect(t.mutation(api.sessions.reportPasskeyProvider, {
    sessionToken: stranger.sessionToken,
    enabled: false,
    sessionId: phone.sessionId,
  } as { sessionToken: string; enabled: boolean })).rejects.toThrow();
  await expect(t.query(api.sessions.passkeyProviders, {
    sessionToken: stranger.sessionToken,
    accountId: ownerId,
  } as { sessionToken: string })).rejects.toThrow();

  await t.mutation(api.sessions.reportPasskeyProvider, { sessionToken: stranger.sessionToken, enabled: true });
  expect((await t.query(api.sessions.passkeyProviders, { sessionToken: browser.sessionToken })).map((entry) => entry.sessionId))
    .toEqual([phone.sessionId]);
  expect((await t.query(api.sessions.passkeyProviders, { sessionToken: stranger.sessionToken })).map((entry) => entry.sessionId))
    .toEqual([stranger.sessionId]);

  // Unknown, expired, revoked, and pipeline tokens are all refused with NOT_SIGNED_IN.
  for (const badToken of ["unknown-token", expired.sessionToken, revoked.sessionToken, "pipeline-token"]) {
    expect(await refusal(t.mutation(api.sessions.reportPasskeyProvider, { sessionToken: badToken, enabled: true }))).toBe(NOT_SIGNED_IN);
    expect(await refusal(t.query(api.sessions.passkeyProviders, { sessionToken: badToken }))).toBe(NOT_SIGNED_IN);
  }
  expect((await sessionOf(expired.sessionId))?.passkeyProviderEnabled).toBeUndefined();
  expect((await sessionOf(revoked.sessionId))?.passkeyProviderEnabled).toBeUndefined();

  // An orphaned session whose account no longer exists is refused.
  await t.run(async ({ db }) => {
    const goneAccountId = await db.insert("accounts", { username: "gone", webAuthnUserId: "gone", createdAt: T0 });
    await db.insert("sessions", {
      accountId: goneAccountId,
      tokenHash: await sha256Hex("orphan-token"),
      origin: "browser",
      createdAt: T0,
      expiresAt: T0 + SESSION_MS,
    });
    await db.delete(goneAccountId);
  });
  expect(await refusal(t.mutation(api.sessions.reportPasskeyProvider, { sessionToken: "orphan-token", enabled: true }))).toBe(NOT_SIGNED_IN);
  expect(await refusal(t.query(api.sessions.passkeyProviders, { sessionToken: "orphan-token" }))).toBe(NOT_SIGNED_IN);
});

test("a live session without a linked device row still reports and appears in passkeyProviders", async () => {
  setSystemTime(T0);
  const { t, ownerId, browser } = await fixture();
  const unlinkedToken = "unlinked-native";
  const unlinkedSessionId = await t.run(async ({ db }) =>
    db.insert("sessions", {
      accountId: ownerId,
      tokenHash: await sha256Hex(unlinkedToken),
      origin: "browser",
      createdAt: T0,
      expiresAt: T0 + SESSION_MS,
    }),
  );

  const report = await t.mutation(api.sessions.reportPasskeyProvider, { sessionToken: unlinkedToken, enabled: true });
  expect(report.passkeyProviderUpdatedAt).toBeGreaterThanOrEqual(T0);
  expect(report.passkeyProviderUpdatedAt).toBeLessThan(T0 + 1000);
  expect(await t.query(api.sessions.passkeyProviders, { sessionToken: browser.sessionToken })).toEqual([
    {
      sessionId: unlinkedSessionId,
      thisSession: false,
      thisDevice: false,
      passkeyProviderEnabled: true,
      passkeyProviderUpdatedAt: report.passkeyProviderUpdatedAt,
    },
  ]);
});
