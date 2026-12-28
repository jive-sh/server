import { expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { ConvexError } from "convex/values";
import type { Id } from "../convex/_generated/dataModel";
import { api, internal } from "../convex/_generated/api";
import { SESSION_ADMIN_REQUIRED } from "../convex/model/sessionAdmins";
import { sha256Hex } from "../convex/model/tokens";
import schema from "../convex/schema";

/** Who each function refuses, for the checks whose loss no other test would notice. */

const modules = {
  "../convex/_generated/api.js": () => import("../convex/_generated/api.js"),
  "../convex/linkedDevices.ts": () => import("../convex/linkedDevices"),
  "../convex/organizations.ts": () => import("../convex/organizations"),
};

async function twoAccounts() {
  const t = convexTest(schema, modules);
  const now = Date.now();
  const ids = await t.run(async ({ db }) => {
    const owner = await db.insert("accounts", { username: "owner", webAuthnUserId: "owner", createdAt: now });
    const other = await db.insert("accounts", { username: "other", webAuthnUserId: "other", createdAt: now });
    const deviceOf = (accountId: Id<"accounts">, sessionAdmin: boolean) =>
      db.insert("linkedDevices", { accountId, kind: "phone", trusted: false, firstSeenAt: now, secretHash: accountId + sessionAdmin, sessionAdmin });
    return { owner, other, admin: await deviceOf(owner, true), plain: await deviceOf(owner, false), othersAdmin: await deviceOf(other, true) };
  });
  const signIn = async (accountId: Id<"accounts">, device: { readonly deviceId: Id<"linkedDevices"> } | Record<string, never>) => {
    const sessionToken = crypto.randomUUID();
    const tokenHash = await sha256Hex(sessionToken);
    await t.run(({ db }) => db.insert("sessions", { accountId, ...device, tokenHash, origin: "browser", createdAt: now, expiresAt: now + 60_000 }));
    return sessionToken;
  };
  return { t, now, signIn, ...ids };
}

async function refusal(call: Promise<unknown>): Promise<unknown> {
  const answer = await call.catch((cause: unknown) => cause);
  if (!(answer instanceof ConvexError)) throw new Error("the call wasn't refused");
  return answer.data;
}

test("a session on another account's admin device, and one on no device, may not sign another device out", async () => {
  const { t, signIn, owner, plain, othersAdmin } = await twoAccounts();
  for (const sessionToken of [await signIn(owner, { deviceId: othersAdmin }), await signIn(owner, {})]) {
    expect(await refusal(t.mutation(api.linkedDevices.signOut, { sessionToken, deviceId: plain }))).toBe(SESSION_ADMIN_REQUIRED);
  }
  const devices = await t.run(({ db }) => db.query("linkedDevices").collect());
  expect(devices.filter((device) => "signedOutAt" in device)).toEqual([]);
});

test("signing a device out deletes its approval registration, so its push token is free again", async () => {
  const { t, now, signIn, owner, admin } = await twoAccounts();
  await t.run(({ db }) =>
    db.insert("approvalDevices", { accountId: owner, deviceId: admin, expoPushToken: "ExponentPushToken[one]", label: "Phone", createdAt: now }),
  );
  await t.mutation(api.linkedDevices.signOut, { sessionToken: await signIn(owner, { deviceId: admin }), deviceId: admin });
  expect(await t.run(({ db }) => db.query("approvalDevices").collect())).toEqual([]);
});

test("a member who owns no organization is no owner, whatever organization they belong to", async () => {
  const { t, signIn, owner, other } = await twoAccounts();
  await t.run(async ({ db }) => {
    const organizationId = await db.insert("organizations", {
      name: "acme",
      seeded: true,
      convexServer: { hosting: "managed", url: "https://acme.convex.cloud", team: 1 },
    });
    await db.insert("organizationMemberships", { organizationId, accountId: owner, role: "owner" });
    await db.insert("organizationMemberships", { organizationId, accountId: other, role: "member" });
  });
  const serversOf = async (accountId: Id<"accounts">) =>
    await t.query(internal.organizations.ownedManagedServers, { sessionToken: await signIn(accountId, {}), team: 1 });
  expect(await serversOf(owner)).toEqual({ status: "owner", managed: [{ name: "acme", url: "https://acme.convex.cloud" }] });
  expect(await serversOf(other)).toEqual({ status: "ownsNone" });
});

test("an organization whose recorded owner's account was deleted gets no membership from a deploy", async () => {
  const { t, other } = await twoAccounts();
  await t.run(async ({ db }) => {
    await db.insert("organizations", { name: "left", seeded: true, ownerAccountId: other });
    await db.delete(other);
  });
  await t.mutation(internal.organizations.initializeMemberships, {});
  expect(await t.run(({ db }) => db.query("organizationMemberships").collect())).toEqual([]);
});
