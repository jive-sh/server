import { expect, setSystemTime, test } from "bun:test";
import { convexTest } from "convex-test";
import { api, internal } from "../convex/_generated/api";
import { hasLiveSession, liveSessionsOfAccount, SESSION_MS } from "../convex/model/sessions";
import { sha256Hex } from "../convex/model/tokens";
import schema from "../convex/schema";
import { Option } from "effect";
import { maybe, present } from "./support/calls";

const modules = {
  "../convex/_generated/api.js": () => import("../convex/_generated/api.js"),
  "../convex/linkedDevices.ts": () => import("../convex/linkedDevices"),
  "../convex/accounts.ts": () => import("../convex/accounts"),
  "../convex/sessions.ts": () => import("../convex/sessions"),
};

const T0 = Date.UTC(2026, 11, 1);
const hour = 60 * 60 * 1000;
const args = { sessionToken: "person" };
const computer = { kind: "computer", publicKey: "machine-key", osName: "Desk", keyStorage: "file" } as const;

async function fixture() {
  const t = convexTest(schema, modules);
  const sessionId = await t.run(async ({ db }) => {
    const accountId = await db.insert("accounts", { username: "viewer", webAuthnUserId: "viewer", createdAt: T0 });
    return db.insert("sessions", { accountId, tokenHash: await sha256Hex(args.sessionToken), origin: "browser", createdAt: T0, expiresAt: T0 + SESSION_MS });
  });
  return { t, session: () => t.run(({ db }) => db.get(sessionId)) };
}

test("a person who only reads and opens daily stays signed in", async () => {
  setSystemTime(T0);
  try {
    const { t } = await fixture();
    const opened = await present(t.mutation(api.sessions.renew, args));
    expect(opened.username).toBe("viewer");
    expect(opened.sessionExpiresAt).toBeGreaterThanOrEqual(T0 + SESSION_MS);
    for (const elapsed of [6 * hour, 23 * hour, 46 * hour, 69 * hour]) {
      setSystemTime(T0 + elapsed);
      expect((await present(t.query(api.accounts.me, args))).username).toBe("viewer");
      const renewed = await present(t.mutation(api.sessions.renew, args));
      expect(renewed.sessionExpiresAt).toBeGreaterThanOrEqual(T0 + elapsed + SESSION_MS);
      expect(renewed.sessionExpiresAt).toBeLessThan(T0 + elapsed + SESSION_MS + 1000);
    }
  } finally {
    setSystemTime();
  }
});

const minute = 60 * 1000;

test("a use within 15 minutes of the session's last write leaves its row as it was, and the session still lasts a day after that use", async () => {
  setSystemTime(T0);
  try {
    const { t, session } = await fixture();
    setSystemTime(T0 + 14 * minute);
    const unmoved = await present(session());
    expect((await present(t.mutation(api.sessions.renew, args))).sessionExpiresAt).toBe(T0 + 14 * minute + SESSION_MS);
    // The row every cached query of this session read stays as it was.
    expect(await present(session())).toEqual(unmoved);
    expect((await present(t.query(api.accounts.me, args))).sessionExpiresAt).toBe(T0 + 14 * minute + SESSION_MS);
    // Past the row's end, the session is live until a day after its last use, and then never again.
    setSystemTime(T0 + 13 * minute + SESSION_MS);
    expect((await present(t.query(api.accounts.me, args))).sessionExpiresAt).toBe(T0 + 14 * minute + SESSION_MS);
    setSystemTime(T0 + 14 * minute + SESSION_MS);
    expect(await maybe(t.query(api.accounts.me, args))).toEqual(Option.none());
    expect(await maybe(t.mutation(api.sessions.renew, args))).toEqual(Option.none());
    setSystemTime(T0 + 20 * minute + SESSION_MS);
    expect(await maybe(t.query(api.accounts.me, args))).toEqual(Option.none());
  } finally {
    setSystemTime();
  }
});

test("a session live only by its exact end is one of the account's live sessions, and signing out ends it at once", async () => {
  setSystemTime(T0);
  try {
    const { t, session } = await fixture();
    const { accountId } = await present(session());
    setSystemTime(T0 + 14 * minute);
    await t.mutation(api.sessions.renew, args);
    setSystemTime(T0 + 5 * minute + SESSION_MS);
    expect((await t.run(({ db }) => liveSessionsOfAccount(db, accountId))).map(({ _id }) => _id)).toEqual([(await present(session()))._id]);
    expect(await t.run(({ db }) => hasLiveSession(db, accountId))).toBe(true);
    await t.mutation(api.sessions.signOut, args);
    expect(await maybe(t.query(api.accounts.me, args))).toEqual(Option.none());
    expect(await maybe(t.mutation(api.sessions.renew, args))).toEqual(Option.none());
    expect(await t.run(({ db }) => liveSessionsOfAccount(db, accountId))).toEqual([]);
    expect(await t.run(({ db }) => hasLiveSession(db, accountId))).toBe(false);
  } finally {
    setSystemTime();
  }
});

test("a session whose exact end has passed is none of the account's live sessions", async () => {
  setSystemTime(T0);
  try {
    const { t, session } = await fixture();
    const { accountId } = await present(session());
    setSystemTime(T0 + 14 * minute);
    await t.mutation(api.sessions.renew, args);
    setSystemTime(T0 + 14 * minute + SESSION_MS);
    expect(await t.run(({ db }) => liveSessionsOfAccount(db, accountId))).toEqual([]);
    expect(await t.run(({ db }) => hasLiveSession(db, accountId))).toBe(false);
  } finally {
    setSystemTime();
  }
});

test("a day of background reads alone leaves a session expired", async () => {
  setSystemTime(T0);
  try {
    const { t, session } = await fixture();
    setSystemTime(T0 + 23 * hour);
    expect((await present(t.query(api.accounts.me, args))).sessionExpiresAt).toBe(T0 + SESSION_MS);
    expect((await present(session())).expiresAt).toBe(T0 + SESSION_MS);
    setSystemTime(T0 + SESSION_MS);
    expect(await maybe(t.query(api.accounts.me, args))).toEqual(Option.none());
    expect(await maybe(t.mutation(api.sessions.renew, args))).toEqual(Option.none());
    expect(await t.mutation(internal.linkedDevices.checkIn, { ...args, device: computer })).toMatchObject({ status: "refused" });
    expect((await present(session())).expiresAt).toBe(T0 + SESSION_MS);
  } finally {
    setSystemTime();
  }
});

test("a periodic signed computer check-in renews only its live session, and sign-out cannot be reversed", async () => {
  setSystemTime(T0);
  try {
    const { t, session } = await fixture();
    setSystemTime(T0 + 20 * hour);
    expect(await t.mutation(internal.linkedDevices.checkIn, { ...args, device: computer })).toEqual({ status: "recorded" });
    const renewed = (await present(session())).expiresAt;
    expect(renewed).toBeGreaterThanOrEqual(T0 + 20 * hour + SESSION_MS);
    setSystemTime(T0 + 21 * hour);
    expect(await t.mutation(internal.linkedDevices.checkIn, { ...args, device: { ...computer, publicKey: "another" } })).toMatchObject({ status: "refused" });
    expect((await present(session())).expiresAt).toBe(renewed);
    await t.mutation(api.sessions.signOut, args);
    const revoked = await present(session());
    expect(Option.getOrThrow(Option.fromNullishOr(revoked.revokedAt))).toBeGreaterThanOrEqual(T0 + 21 * hour);
    expect(await maybe(t.mutation(api.sessions.renew, args))).toEqual(Option.none());
    expect(await t.mutation(internal.linkedDevices.checkIn, { ...args, device: computer })).toMatchObject({ status: "refused" });
    expect(await present(session())).toEqual(revoked);
  } finally {
    setSystemTime();
  }
});

test("phone and browser check-ins renew as well", async () => {
  setSystemTime(T0);
  try {
    const { t, session } = await fixture();
    setSystemTime(T0 + 23 * hour);
    for (const kind of ["phone", "browser"] as const) {
      expect(
        await t.mutation(internal.linkedDevices.checkIn, {
          ...args,
          device: { kind, osName: kind, secretHash: "app-secret" },
        }),
      ).toEqual({ status: "recorded" });
      expect((await present(session())).expiresAt).toBeGreaterThanOrEqual(T0 + 23 * hour + SESSION_MS);
    }
  } finally {
    setSystemTime();
  }
});
