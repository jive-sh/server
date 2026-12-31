import { expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { Option } from "effect";
import { api, internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { EVENTS_KEPT_MS } from "../convex/model/deviceEvents";
import { forgetDevice } from "../convex/model/linkedDevices";
import { UNUSABLE_SIGN_IN_REQUEST } from "../convex/model/signInRequests";
import { sha256Hex } from "../convex/model/tokens";
import schema from "../convex/schema";
import { maybe, present, refusal, type Row } from "./support/calls";

/** What an expired sign-in request still says, to whom, and for how long. */

const LINK = "link-secret";
const MACHINE = { publicKey: "machine-public-key", osName: "Example laptop", keyStorage: "file", keyName: "plain-copper-lantern" };
const PLACE = { ipAddress: "203.0.113.7", location: { city: "Toronto", region: "Ontario", countryCode: "CA", latitude: 43.7, longitude: -79.4 } };
const CALLERS = [{ programs: [], executableNames: ["launchd", "jive"] }];

type Fields<Table extends "signInRequests" | "sessions", Field extends keyof Row<Table>> = Pick<Row<Table>, Field>;

async function setUp() {
  const t = convexTest(schema, {
    "../convex/_generated/api.js": () => import("../convex/_generated/api.js"),
    "../convex/auth.ts": () => import("../convex/auth"),
    "../convex/signInRequests.ts": () => import("../convex/signInRequests"),
  });
  const now = Date.now();
  const later = now + 60_000;
  const ids = await t.run(async ({ db }) => {
    const accountWithPasskey = async (username: string) => {
      const accountId = await db.insert("accounts", { username, webAuthnUserId: username, createdAt: 1 });
      return { accountId, passkeyId: await db.insert("passkeys", { accountId, credentialId: username, publicKey: "key", createdAt: 1 }) };
    };
    const owner = await accountWithPasskey("owner");
    const phone = { accountId: owner.accountId, kind: "phone", trusted: false, firstSeenAt: 1, secretHash: "phone", sessionAdmin: true } as const;
    return { owner, other: await accountWithPasskey("other"), adminId: await db.insert("linkedDevices", phone) };
  });
  const sessionOf = async <Field extends keyof Row<"sessions">>(accountId: Id<"accounts">, fields: Fields<"sessions", Field>) => {
    const sessionToken = `jive_${crypto.randomUUID()}`;
    const tokenHash = await sha256Hex(sessionToken);
    await t.run(({ db }) => db.insert("sessions", { accountId, tokenHash, origin: "browser", createdAt: 1, expiresAt: later, ...fields }));
    return sessionToken;
  };
  const approvalLinkHash = await sha256Hex(LINK);
  /** Opens a request that asks the owner, with its entry in the owner's history, as `signInRequests:store` does. */
  const ask = <Field extends keyof Row<"signInRequests">>(fields: Fields<"signInRequests", Field>) =>
    t.run(async ({ db }) => {
      const { accountId } = ids.owner;
      const request = { claimSecretHash: "claim", approvalLinkHash, forAccountId: accountId, expiresAt: later, callers: CALLERS, ...PLACE };
      const requestId = await db.insert("signInRequests", { ...request, ...fields });
      const stored = await present(db.get(requestId));
      const asked = { accountId, at: now, event: "request", outcome: "pending", requestId, ...PLACE } as const;
      const kept = Option.match(Option.fromUndefinedOr(stored.callers), { onNone: () => ({}), onSome: (programs) => ({ callers: programs }) });
      return { requestId, entryId: await db.insert("deviceEvents", { ...asked, ...kept }) };
    });
  const expire = (id: Id<"signInRequests">) => t.mutation(internal.signInRequests.deleteRequest, { id });
  const details = (sessionToken: string, requestId: string) => maybe(t.query(api.signInRequests.describeExpired, { sessionToken, requestId }));
  /** Signs an account in through the request's own link, which approves the request. */
  const approveByLink = (account: typeof ids.owner, requestId: Id<"signInRequests">) =>
    t.mutation(internal.auth.openSession, { ...account, tokenHash: crypto.randomUUID(), signInRequestId: requestId, approvalLinkSecret: LINK });
  const entry = (id: Id<"deviceEvents">) => present(t.run(({ db }) => db.get(id)));
  return { t, now, ...ids, sessionOf, ask, expire, details, approveByLink, entry };
}

test("an expired request still says what its approval page showed, to the account it asked", async () => {
  const { t, now, owner, sessionOf, ask, expire, details } = await setUp();
  const sessionToken = await sessionOf(owner.accountId, {});
  const nickname = "Work laptop";
  const { publicKey } = MACHINE;
  await t.run(({ db }) =>
    db.insert("linkedDevices", { accountId: owner.accountId, kind: "computer", publicKey, nickname, trusted: true, firstSeenAt: 1, sessionAdmin: false }),
  );
  const known = await ask({ machine: MACHINE, jiveVersion: "0.30.0" });
  const unknown = await ask({ machine: { ...MACHINE, publicKey: "another-public-key" } });
  expect(await present(t.query(api.signInRequests.describe, { requestId: known.requestId }))).toMatchObject({ machine: { name: nickname, trusted: true } });
  // One still waiting has not expired.
  expect(await details(sessionToken, known.requestId)).toEqual(Option.none());

  await expire(known.requestId);
  await expire(unknown.requestId);
  const shown = { callers: [{ programs: ["launchd", "jive"] }], requestedAt: now, ...PLACE };
  const { keyName } = MACHINE;
  expect(await maybe(t.query(api.signInRequests.describe, { requestId: known.requestId }))).toEqual(Option.none());
  expect(await details(sessionToken, known.requestId)).toEqual(
    Option.some({ ...shown, jiveVersion: "0.30.0", machine: { name: nickname, trusted: true, keyName } }),
  );
  expect(await details(sessionToken, unknown.requestId)).toEqual(Option.some({ ...shown, machine: { name: MACHINE.osName, trusted: false, keyName } }));
});

test("one from jive 0.12 or older says that it named no machine", async () => {
  const { now, owner, sessionOf, ask, expire, details } = await setUp();
  const { requestId } = await ask({ callers: [], previousSignInAt: 1 });
  await expire(requestId);
  expect(await details(await sessionOf(owner.accountId, {}), requestId)).toEqual(
    Option.some({ callers: [], requestedAt: now, ...PLACE, jiveVersion: "0.12 or older", unidentifiedMachine: {} }),
  );
});

test("another account, nobody signed in and an ended session are answered as for a request that never existed", async () => {
  const { t, now, owner, other, sessionOf, ask, expire, details } = await setUp();
  const { requestId } = await ask({ machine: MACHINE });
  await expire(requestId);
  const own = await sessionOf(owner.accountId, {});
  expect(Option.isSome(await details(own, requestId))).toBe(true);
  const neverAsked = await t.run(async ({ db }) => {
    const id = await db.insert("signInRequests", { claimSecretHash: "claim", expiresAt: 1 });
    await db.delete(id);
    return id;
  });
  for (const nothing of [neverAsked, "not-an-id", ""]) expect(await details(own, nothing)).toEqual(Option.none());
  for (const sessionToken of [
    await sessionOf(other.accountId, {}),
    await sessionOf(owner.accountId, { revokedAt: now }),
    await sessionOf(owner.accountId, { expiresAt: now - 1 }),
    "jive_unknown",
    "",
  ])
    expect(await details(sessionToken, requestId)).toEqual(Option.none());
});

test("a request somebody approved, refused or claimed never says it expired", async () => {
  const { owner, other, adminId, t, sessionOf, ask, expire, details, approveByLink, entry } = await setUp();
  const own = await sessionOf(owner.accountId, { deviceId: adminId });
  const theirs = await sessionOf(other.accountId, {});
  const saysNothing = async (requestId: Id<"signInRequests">) => {
    await expire(requestId);
    for (const sessionToken of [own, theirs]) expect(await details(sessionToken, requestId)).toEqual(Option.none());
  };

  const refused = await ask({ machine: MACHINE });
  await t.mutation(api.signInRequests.refuse, { sessionToken: own, requestId: refused.requestId });
  await saysNothing(refused.requestId);
  expect(await entry(refused.entryId)).toMatchObject({ outcome: "refused" });
  const approved = await ask({ machine: MACHINE });
  await approveByLink(owner, approved.requestId);
  await saysNothing(approved.requestId);
  expect(await entry(approved.entryId)).toMatchObject({ outcome: "approved" });
  // The history of the account it asked calls this one expired, since the approval was another account's.
  const elsewhere = await ask({ machine: MACHINE });
  await approveByLink(other, elsewhere.requestId);
  await saysNothing(elsewhere.requestId);
  expect(await entry(elsewhere.entryId)).toMatchObject({ outcome: "expired" });

  // The request itself decides, whatever its entry says.
  for (const askAnswered of [
    () => ask({ machine: MACHINE, approvedAccountId: owner.accountId }),
    () => ask({ machine: MACHINE, refusedAt: 1 }),
    () => ask({ machine: MACHINE, claimedAt: 1 }),
  ]) {
    const { requestId, entryId } = await askAnswered();
    await saysNothing(requestId);
    expect(await entry(entryId)).not.toHaveProperty("expiredRequest");
  }
});

test("nothing is said once the history no longer keeps the entry, or its device is forgotten", async () => {
  const { t, now, owner, sessionOf, ask, expire, details } = await setUp();
  const sessionToken = await sessionOf(owner.accountId, {});
  const { requestId, entryId } = await ask({ machine: MACHINE });
  await expire(requestId);
  const isSaidAt = async (at: number) => {
    await t.run(({ db }) => db.patch(entryId, { at }));
    return Option.isSome(await details(sessionToken, requestId));
  };
  expect(await isSaidAt(now - EVENTS_KEPT_MS + 60_000)).toBe(true);
  expect(await isSaidAt(now - EVENTS_KEPT_MS)).toBe(false);
  expect(await isSaidAt(now)).toBe(true);
  await t.run(async ({ db }) => {
    const { publicKey } = MACHINE;
    const deviceId = await db.insert("linkedDevices", { accountId: owner.accountId, kind: "computer", publicKey, trusted: false, firstSeenAt: 1 });
    await db.patch(entryId, { deviceId });
    await forgetDevice(db, await present(db.get(deviceId)));
  });
  expect(await details(sessionToken, requestId)).toEqual(Option.none());
});

test("an expired request can't be approved, refused or claimed, before or after it is deleted", async () => {
  const { t, now, owner, adminId, sessionOf, ask, expire, details, approveByLink } = await setUp();
  const sessionToken = await sessionOf(owner.accountId, { deviceId: adminId });
  const { requestId } = await ask({ machine: MACHINE, expiresAt: now - 1 });
  const { passkeyId } = owner;
  const expectUnusable = async () => {
    for (const act of [
      () => t.query(internal.signInRequests.approvalSubject, { sessionToken, requestId }),
      () => t.mutation(internal.signInRequests.approveFromDevice, { sessionToken, requestId, deviceId: adminId, passkeyId }),
      () => t.mutation(api.signInRequests.refuse, { sessionToken, requestId }),
      () => approveByLink(owner, requestId),
    ])
      expect(await refusal(act())).toBe(UNUSABLE_SIGN_IN_REQUEST);
    const claim = { requestId, claimSecretHash: "claim", tokenHash: "claimed" };
    expect(await t.mutation(internal.signInRequests.claimWithToken, claim)).toEqual({ status: "gone" });
  };
  await expectUnusable();
  await expire(requestId);
  await expectUnusable();
  expect(Option.isSome(await details(sessionToken, requestId))).toBe(true);
});

test("launch arguments, keys and secrets are neither kept with an expired request nor said, whichever version stored it", async () => {
  const { t, owner, sessionOf, ask, expire, details, entry } = await setUp();
  const sessionToken = await sessionOf(owner.accountId, {});
  const labelled: Required<Pick<Row<"signInRequests">, "callers">>["callers"] = [
    { programs: ["worker --token synthetic-secret"] },
    { programs: ["sh -c synthetic-secret"], executableNames: ["zsh", "jive"] },
  ];
  const { requestId, entryId } = await ask({ machine: MACHINE, callers: labelled });
  await expire(requestId);
  const said = async () => Option.getOrThrow(await details(sessionToken, requestId));
  const programs = [{ programs: [] }, { programs: ["zsh", "jive"] }];
  expect((await said()).callers).toEqual(programs);
  const keptAndSaid = JSON.stringify([await entry(entryId), await said()]);
  for (const hidden of ["synthetic-secret", MACHINE.publicKey, sessionToken, await sha256Hex(sessionToken), await sha256Hex(LINK)])
    expect(keptAndSaid).not.toContain(hidden);

  await t.run(({ db }) => db.patch(entryId, { callers: labelled }));
  expect((await said()).callers).toEqual(programs);
});

test("one that expired before the server kept what its page showed says nothing", async () => {
  const { t, owner, sessionOf, ask, details } = await setUp();
  const { requestId, entryId } = await ask({ machine: MACHINE });
  await t.run(async ({ db }) => {
    await db.delete(requestId);
    await db.patch(entryId, { outcome: "expired" });
  });
  expect(await details(await sessionOf(owner.accountId, {}), requestId)).toEqual(Option.none());
});
