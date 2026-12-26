import { afterEach, expect, setSystemTime, test } from "bun:test";
import { convexTest } from "convex-test";
import type { Id } from "../convex/_generated/dataModel";
import { api } from "../convex/_generated/api";
import { NOT_SIGNED_IN, SESSION_MS } from "../convex/model/sessions";
import { sha256Hex } from "../convex/model/tokens";
import schema from "../convex/schema";
import { maybe, present, refusal, type Row } from "./support/calls";
import { Array as Arr, Option } from "effect";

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

    const addSession = async <Field extends keyof Row<"sessions">>(accountId: Id<"accounts">, sessionToken: string, fields: Pick<Row<"sessions">, Field>) => {
      const sessionId = await db.insert("sessions", {
        accountId,
        tokenHash: await sha256Hex(sessionToken),
        origin: "browser",
        createdAt: T0,
        expiresAt: T0 + SESSION_MS,
        ...fields,
      });
      return { sessionId, sessionToken };
    };
    const addSessionOn = async <Field extends keyof Row<"linkedDevices">>(
      accountId: Id<"accounts">,
      sessionToken: string,
      device: Pick<Row<"linkedDevices">, Field>,
    ) => {
      const deviceId = await db.insert("linkedDevices", {
        accountId,
        kind: "phone",
        trusted: false,
        firstSeenAt: T0,
        lastCheckInAt: T0,
        secretHash: `secret-${sessionToken}`,
        ...device,
      });
      return { deviceId, ...(await addSession(accountId, sessionToken, { deviceId })) };
    };

    const phone = await addSessionOn(ownerId, "owner-phone", { osName: "Pixel 10 Pro", nickname: "Alex's Phone" });
    const browser = await addSessionOn(ownerId, "owner-browser", { kind: "browser", osName: "Chrome on macOS" });
    const secondPhone = await addSessionOn(ownerId, "owner-iphone", { osName: "iPhone 16" });
    const stranger = await addSessionOn(otherId, "stranger-phone", { osName: "Stranger Phone" });
    const expired = await addSession(ownerId, "owner-expired", { expiresAt: T0 - 1 });
    const revoked = await addSession(ownerId, "owner-revoked", { revokedAt: T0 });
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
  expect((await present(sessionOf(browser.sessionId))).expiresAt).toBe(T0 + SESSION_MS);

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
  const phoneRow = await present(sessionOf(phone.sessionId));
  const browserRow = await present(sessionOf(browser.sessionId));
  expect(Option.getOrThrow(Option.fromNullishOr(phoneRow.passkeyProviderEnabled))).toBe(true);
  expect(Option.getOrThrow(Option.fromNullishOr(phoneRow.passkeyProviderUpdatedAt))).toBe(enabledAt);
  expect(phoneRow.expiresAt).toBeGreaterThanOrEqual(enabledAt + SESSION_MS);
  expect(phoneRow.expiresAt).toBeLessThan(enabledAt + SESSION_MS + 1000);
  expect(Option.flatMapNullishOr(Option.fromNullishOr(browserRow), (found) => found.passkeyProviderEnabled)).toEqual(Option.none());
  expect(Option.flatMapNullishOr(Option.fromNullishOr(browserRow), (found) => found.passkeyProviderUpdatedAt)).toEqual(Option.none());
  expect(browserRow.expiresAt).toBe(T0 + SESSION_MS);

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
  const listedPhone = Option.getOrThrow(Arr.findFirst(devicesAfterEnable, (device) => device.deviceId === phone.deviceId));
  const listedBrowser = Option.getOrThrow(Arr.findFirst(devicesAfterEnable, (device) => device.deviceId === browser.deviceId));
  expect(listedPhone).toMatchObject({
    deviceId: phone.deviceId,
    name: "Alex's Phone",
    passkeyProviderEnabled: true,
    passkeyProviderUpdatedAt: enabledAt,
  });
  expect(listedBrowser).toBeDefined();
  expect("passkeyProviderEnabled" in listedBrowser).toBe(false);
  expect("passkeyProviderUpdatedAt" in listedBrowser).toBe(false);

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
  expect((await present(sessionOf(phone.sessionId))).expiresAt).toBeGreaterThanOrEqual(disabledAt + SESSION_MS);
  expect((await present(sessionOf(phone.sessionId))).expiresAt).toBeLessThan(disabledAt + SESSION_MS + 1000);
  expect(await t.query(api.sessions.passkeyProviders, { sessionToken: browser.sessionToken })).toEqual([]);
  const phoneAfterDisable = Option.getOrThrow(
    Arr.findFirst((await t.query(api.linkedDevices.list, { sessionToken: browser.sessionToken })).devices, (device) => device.deviceId === phone.deviceId),
  );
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
  expect(fromBrowser).toMatchObject([{ name: "iPhone 16" }, { name: "Alex's Phone" }]);

  const fromFirstPhone = await t.query(api.sessions.passkeyProviders, { sessionToken: phone.sessionToken });
  expect(fromFirstPhone).toMatchObject([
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
  const listedPhone = Option.getOrThrow(
    Arr.findFirst((await t.query(api.linkedDevices.list, { sessionToken: browser.sessionToken })).devices, (device) => device.deviceId === phone.deviceId),
  );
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
  expect(await t.query(api.sessions.passkeyProviders, { sessionToken: browser.sessionToken })).toMatchObject([{ deviceId: secondPhone.deviceId }]);
  const signedOutPhone = Option.getOrThrow(
    Arr.findFirst((await t.query(api.linkedDevices.list, { sessionToken: browser.sessionToken })).devices, (device) => device.deviceId === phone.deviceId),
  );
  expect(signedOutPhone.signedIn).toBe(false);
  expect("passkeyProviderEnabled" in signedOutPhone).toBe(false);
  expect("passkeyProviderUpdatedAt" in signedOutPhone).toBe(false);

  // Renew browser past secondPhone's expiry, then advance time so secondPhone expires.
  setSystemTime(T0 + 12 * HOUR);
  await t.mutation(api.sessions.renew, { sessionToken: browser.sessionToken });
  setSystemTime(T0 + HOUR + SESSION_MS + 1000);
  expect(await t.query(api.sessions.passkeyProviders, { sessionToken: browser.sessionToken })).toEqual([]);
  const expiredPhone = Option.getOrThrow(
    Arr.findFirst(
      (await t.query(api.linkedDevices.list, { sessionToken: browser.sessionToken })).devices,
      (device) => device.deviceId === secondPhone.deviceId,
    ),
  );
  expect(expiredPhone.signedIn).toBe(false);
  expect("passkeyProviderEnabled" in expiredPhone).toBe(false);
  expect("passkeyProviderUpdatedAt" in expiredPhone).toBe(false);
});

test("invalid, expired, signed-out, pipeline, orphaned, and other-account sessions are refused or isolated", async () => {
  setSystemTime(T0);
  const { t, ownerId, phone, browser, stranger, expired, revoked, sessionOf } = await fixture();

  await t.mutation(api.sessions.reportPasskeyProvider, { sessionToken: phone.sessionToken, enabled: true });

  // Stranger account cannot read owner's passkey provider sessions or mutate them.
  expect(await t.query(api.sessions.passkeyProviders, { sessionToken: stranger.sessionToken })).toEqual([]);
  const namingAnother: { sessionToken: string; enabled: boolean } = Object.assign(
    { sessionId: phone.sessionId },
    { sessionToken: stranger.sessionToken, enabled: false },
  );
  await expect(t.mutation(api.sessions.reportPasskeyProvider, namingAnother)).rejects.toThrow();
  const readingAnother: { sessionToken: string } = Object.assign({ accountId: ownerId }, { sessionToken: stranger.sessionToken });
  await expect(t.query(api.sessions.passkeyProviders, readingAnother)).rejects.toThrow();

  await t.mutation(api.sessions.reportPasskeyProvider, { sessionToken: stranger.sessionToken, enabled: true });
  expect((await t.query(api.sessions.passkeyProviders, { sessionToken: browser.sessionToken })).map((entry) => entry.sessionId)).toEqual([phone.sessionId]);
  expect((await t.query(api.sessions.passkeyProviders, { sessionToken: stranger.sessionToken })).map((entry) => entry.sessionId)).toEqual([stranger.sessionId]);

  // Unknown, expired, revoked, and pipeline tokens are all refused with NOT_SIGNED_IN.
  for (const badToken of ["unknown-token", expired.sessionToken, revoked.sessionToken, "pipeline-token"]) {
    expect(await refusal(t.mutation(api.sessions.reportPasskeyProvider, { sessionToken: badToken, enabled: true }))).toBe(NOT_SIGNED_IN);
    expect(await refusal(t.query(api.sessions.passkeyProviders, { sessionToken: badToken }))).toBe(NOT_SIGNED_IN);
  }
  expect(Option.flatMapNullishOr(await maybe(sessionOf(expired.sessionId)), (found) => found.passkeyProviderEnabled)).toEqual(Option.none());
  expect(Option.flatMapNullishOr(await maybe(sessionOf(revoked.sessionId)), (found) => found.passkeyProviderEnabled)).toEqual(Option.none());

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
