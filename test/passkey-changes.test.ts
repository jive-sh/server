import { afterEach, beforeEach, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { ConvexError } from "convex/values";
import type { WithoutSystemFields } from "convex/server";
import type { Doc, Id } from "../convex/_generated/dataModel";
import { api, internal } from "../convex/_generated/api";
import { UPDATE_FOR_SESSIONS } from "../convex/model/sessionAdmins";
import { sha256Hex } from "../convex/model/tokens";
import schema from "../convex/schema";
import { challengeIn, createSoftwarePasskey } from "./support/softwareAuthenticator";
import { Option } from "effect";
import { maybe, type Row } from "./support/calls";

/** A passkey prompt is good for one change, by the session, device and request it was issued for, once and in time. */

const domainBefore = Object.entries(process.env).filter(([name]) => name === "WEBSITE_DOMAIN");
beforeEach(() => {
  process.env["WEBSITE_DOMAIN"] = "jive.sh";
});
afterEach(() => {
  delete process.env["WEBSITE_DOMAIN"];
  Object.assign(process.env, Object.fromEntries(domainBefore));
});

const PROMPT_EXPIRED = "This passkey prompt expired. Try again.";
const SESSION_ENDED = "Sign in again: this session has expired or was signed out.";
const LATER = Date.now() + 60_000;

async function setUp() {
  const t = convexTest(schema, {
    "../convex/_generated/api.js": () => import("../convex/_generated/api.js"),
    "../convex/auth.ts": () => import("../convex/auth"),
    "../convex/keychain.ts": () => import("../convex/keychain"),
    "../convex/linkedDevices.ts": () => import("../convex/linkedDevices"),
    "../convex/signInRequests.ts": () => import("../convex/signInRequests"),
    "../convex/machines.ts": () => import("../convex/machines"),
    "../convex/appCrashReports.ts": () => import("../convex/appCrashReports"),
  });
  const passkeys = {
    mine: await createSoftwarePasskey("jive.sh"),
    second: await createSoftwarePasskey("jive.sh"),
    others: await createSoftwarePasskey("jive.sh"),
  };
  const ids = await t.run(async ({ db }) => {
    const owner = await db.insert("accounts", { username: "owner", webAuthnUserId: "owner", createdAt: 1 });
    const other = await db.insert("accounts", { username: "other", webAuthnUserId: "other", createdAt: 1 });
    const add = (accountId: Id<"accounts">, { credentialId, publicKey }: { readonly credentialId: string; readonly publicKey: string }) =>
      db.insert("passkeys", { accountId, credentialId, publicKey, createdAt: 1 });
    const deviceOf = (kind: "phone" | "browser", secretHash: string, sessionAdmin: boolean) =>
      db.insert("linkedDevices", { accountId: owner, kind, trusted: false, firstSeenAt: 1, secretHash, sessionAdmin });
    return {
      owner,
      other,
      mine: await add(owner, passkeys.mine),
      second: await add(owner, passkeys.second),
      others: await add(other, passkeys.others),
      phone: await deviceOf("phone", "phone", true),
      browser: await deviceOf("browser", await sha256Hex("b".repeat(43)), false),
    };
  });
  const sessionOf = async <Field extends keyof Row<"sessions">>(accountId: Id<"accounts">, fields: Pick<Row<"sessions">, Field>) => {
    const sessionToken = crypto.randomUUID();
    const tokenHash = await sha256Hex(sessionToken);
    const sessionId = await t.run(({ db }) => db.insert("sessions", { accountId, tokenHash, origin: "browser", createdAt: 1, expiresAt: LATER, ...fields }));
    return { sessionToken, sessionId };
  };
  /** A prompt stored as given, and the answer of one of the passkeys to it. */
  const promptFor = async (fields: Omit<WithoutSystemFields<Doc<"webAuthnChallenges">>, "challengeHash" | "expiresAt">, passkey = passkeys.mine) => {
    const challenge = btoa(crypto.randomUUID()).replaceAll("=", "").replaceAll("+", "-").replaceAll("/", "_");
    const challengeHash = await sha256Hex(challenge);
    await t.run(({ db }) => db.insert("webAuthnChallenges", { challengeHash, expiresAt: LATER, ...fields }));
    return { challenge, response: await passkey.signIn({ challenge }) };
  };
  return { t, passkeys, ids, sessionOf, promptFor };
}

async function refusal(call: Promise<unknown>): Promise<unknown> {
  const answer = await call.catch((cause: unknown) => cause);
  if (!(answer instanceof ConvexError)) throw new Error(`the call wasn't refused: ${String(answer)}`);
  return answer.data;
}

test("a prompt answers only for the account and the session it was issued to", async () => {
  const { t, ids, sessionOf, promptFor } = await setUp();
  const { sessionToken, sessionId } = await sessionOf(ids.owner, {});
  const another = await sessionOf(ids.owner, {});
  for (const issuedTo of [
    { accountId: ids.other, sessionId },
    { accountId: ids.owner, sessionId: another.sessionId },
    { sessionId },
    { accountId: ids.owner },
  ]) {
    expect(await refusal(t.action(api.keychain.openPhoneLink, { sessionToken, ...(await promptFor({ purpose: "linkPhone", ...issuedTo })) }))).toBe(
      PROMPT_EXPIRED,
    );
  }
  const good = await promptFor({ purpose: "linkPhone", accountId: ids.owner, sessionId });
  expect(await t.action(api.keychain.openPhoneLink, { sessionToken, ...good })).toHaveProperty("claimSecret");
});

test("a prompt answers only for the device and the request it names, and for none when the change names none", async () => {
  const { t, ids, sessionOf, promptFor } = await setUp();
  const { sessionToken, sessionId } = await sessionOf(ids.owner, { deviceId: ids.phone });
  const issued = { accountId: ids.owner, sessionId };
  const turnOn = async (named: object) =>
    t.action(api.linkedDevices.turnOnSessionAdmin, { sessionToken, ...(await promptFor({ purpose: "enableSessionAdmin", ...issued, ...named })) });
  for (const named of [{ deviceId: ids.browser }, {}]) expect(await refusal(turnOn(named))).toBe(PROMPT_EXPIRED);
  await turnOn({ deviceId: ids.phone });
  const requests = await t.run(async ({ db }) => ({
    asked: await db.insert("signInRequests", { claimSecretHash: "claim", forAccountId: ids.owner, expiresAt: LATER }),
    another: await db.insert("signInRequests", { claimSecretHash: "claim", forAccountId: ids.owner, expiresAt: LATER }),
  }));
  const approve = async (named: object) =>
    t.action(api.signInRequests.approve, {
      sessionToken,
      requestId: requests.asked,
      ...(await promptFor({ purpose: "approveAsSessionAdmin", ...issued, deviceId: ids.phone, ...named })),
    });
  for (const named of [{ requestId: requests.another }, {}]) expect(await refusal(approve(named))).toBe(PROMPT_EXPIRED);
  await approve({ requestId: requests.asked });
  // A prompt that names a device is for that device's change, so it links no phone.
  expect(
    await refusal(t.action(api.keychain.openPhoneLink, { sessionToken, ...(await promptFor({ purpose: "linkPhone", ...issued, deviceId: ids.phone })) })),
  ).toBe(PROMPT_EXPIRED);
});

test("a prompt that ended is spent without an answer, and one nobody was asked for makes no account and adds no passkey", async () => {
  const { t, ids, passkeys, sessionOf, promptFor } = await setUp();
  const challengeHash = await sha256Hex("ended");
  await t.run(({ db }) => db.insert("webAuthnChallenges", { challengeHash, purpose: "signIn", expiresAt: 1 }));
  expect(await maybe(t.mutation(internal.auth.spendChallenge, { challengeHash, purpose: "signIn" }))).toEqual(Option.none());
  const prompt = { challenge: "unknown", user: { id: "user" } };
  expect(await refusal(t.action(api.auth.register, { challenge: challengeIn(prompt), response: await passkeys.mine.register(prompt) }))).toBe(PROMPT_EXPIRED);
  const { sessionToken, sessionId } = await sessionOf(ids.owner, {});
  const { challenge } = await promptFor({ purpose: "addPasskey", accountId: ids.owner, sessionId });
  expect(
    await refusal(t.action(api.auth.addPasskey, { sessionToken, challenge, response: await passkeys.mine.register({ challenge, user: { id: "owner" } }) })),
  ).toBe(PROMPT_EXPIRED);
});

test("a passkey is added only to a live session, for a phone link only while its permission is open, and once", async () => {
  const { t, ids, passkeys, sessionOf } = await setUp();
  const live = await sessionOf(ids.owner, {});
  const ended = await sessionOf(ids.owner, { revokedAt: 1 });
  const spent = await sessionOf(ids.owner, { addsPasskey: { authorizedBy: ids.mine, until: 1 } });
  const linked = await sessionOf(ids.owner, { addsPasskey: { authorizedBy: ids.mine, until: LATER } });
  const attach = (sessionToken: string, phoneLink: boolean, credentialId = "new") =>
    t.mutation(internal.auth.attachPasskey, { sessionToken, authorizedBy: ids.mine, phoneLink, credentialId, publicKey: "key" });
  expect(await refusal(attach(ended.sessionToken, false))).toBe(SESSION_ENDED);
  for (const { sessionToken } of [live, spent]) expect(await refusal(attach(sessionToken, true))).toContain("Adding a passkey takes one");
  expect(await refusal(attach(live.sessionToken, false, passkeys.others.credentialId))).toBe("That passkey is already registered.");
  await attach(linked.sessionToken, true);
  expect(await refusal(attach(linked.sessionToken, true, "newer"))).toContain("Adding a passkey takes one");
});

test("a registered passkey makes no second account, and a session opens only with a passkey the account still has", async () => {
  const { t, ids, passkeys } = await setUp();
  const account = { webAuthnUserId: "new", username: "new-name", publicKey: "key", tokenHash: "hash" };
  expect(await refusal(t.mutation(internal.auth.createAccount, { ...account, credentialId: passkeys.mine.credentialId }))).toBe(
    "That passkey is already registered. Sign in instead.",
  );
  const open = (passkeyId: Id<"passkeys">, more = {}) =>
    t.mutation(internal.auth.openSession, { accountId: ids.owner, passkeyId, tokenHash: crypto.randomUUID(), ...more });
  expect(await refusal(open(ids.others))).toBe("That passkey is not registered with Jive.");
  await t.run(({ db }) => db.delete(ids.second));
  expect(await refusal(open(ids.second))).toBe("That passkey is not registered with Jive.");
  // An app from before links had secrets sends none.
  expect(await refusal(open(ids.mine, { signInRequestId: "request" }))).toBe(UPDATE_FOR_SESSIONS);
  expect(await open(ids.mine)).toMatchObject({ username: "owner" });
});

test("removing a passkey is never answered by that passkey, and ends each session no other passkey is known to have opened", async () => {
  const { t, ids, passkeys, sessionOf, promptFor } = await setUp();
  const caller = await sessionOf(ids.owner, { passkeyId: ids.mine });
  const removal = { purpose: "removePasskey" as const, accountId: ids.owner, sessionId: caller.sessionId, removes: ids.second };
  const { challenge } = await promptFor(removal);
  // Refused for naming the passkey, before its answer is even checked.
  expect(
    await refusal(
      t.action(api.keychain.removePasskey, {
        sessionToken: caller.sessionToken,
        passkeyId: ids.second,
        challenge,
        response: { id: passkeys.second.credentialId },
      }),
    ),
  ).toBe("Removing a passkey takes another of this account's passkeys.");
  const older = await sessionOf(ids.owner, {});
  const kept = await sessionOf(ids.owner, { passkeyId: ids.mine });
  expect(await t.mutation(internal.keychain.detachPasskey, { sessionToken: caller.sessionToken, passkeyId: ids.second, authorizedBy: ids.mine })).toEqual({
    sessionsEnded: 1,
  });
  const ended = (await t.run(({ db }) => db.query("sessions").withIndex("by_creation_time").take(256)))
    .filter((row) => "revokedAt" in row)
    .map(({ _id }) => _id);
  expect(ended).toEqual([older.sessionId]);
  expect(ended).not.toContain(kept.sessionId);
});

test("a phone link is opened only with a passkey of the account", async () => {
  const { t, ids, sessionOf } = await setUp();
  const { sessionToken } = await sessionOf(ids.owner, {});
  const store = (passkeyId: Id<"passkeys">) => t.mutation(internal.keychain.storePhoneLink, { sessionToken, passkeyId, claimSecretHash: "claim" });
  expect(await refusal(store(ids.others))).toBe("Use a passkey this account already has.");
  expect(await store(ids.mine)).toHaveProperty("requestId");
});

test("a device without a machine key is no machine, and one that isn't a phone reports no crash", async () => {
  const { t, ids, sessionOf } = await setUp();
  const { sessionToken } = await sessionOf(ids.owner, { deviceId: ids.browser });
  expect(await refusal(t.mutation(api.machines.rename, { sessionToken, machineId: ids.phone, nickname: "Mine" }))).toContain("machine");
  const report = { kind: "uncaught-js" as const, at: Date.now(), runtime: "1", stack: [] };
  expect(await t.mutation(api.appCrashReports.record, { sessionToken, deviceSecret: "b".repeat(43), report })).toBe(false);
});

test("a request approved by an account deleted since opens no session", async () => {
  const { t, ids } = await setUp();
  const requestId = await t.run(async ({ db }) => {
    const request = await db.insert("signInRequests", { claimSecretHash: "claim", expiresAt: LATER, approvedAccountId: ids.other });
    await db.delete(ids.other);
    return request;
  });
  expect(await t.mutation(internal.signInRequests.claimWithToken, { requestId, claimSecretHash: "claim", tokenHash: "hash" })).toEqual({ status: "gone" });
});
