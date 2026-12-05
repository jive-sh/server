import { expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { componentsGeneric, type FunctionReference } from "convex/server";
import { v } from "convex/values";
import { api, internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import schema from "../convex/schema";
import accountKeysSchema from "../convex/components/accountKeys/schema";
import { mutation, query } from "../convex/components/accountKeys/_generated/server";
import { sha256Hex } from "../convex/model/tokens";

/**
 * Who may create organizations is the `admin` platform role on the account record (`model/platformRole.ts`), given once
 * by the deploy to the account the creator records name (`platformRoles.ts`). No name an account has, chose or was
 * given at sign-up grants it.
 */

const modules = {
  "../convex/_generated/api.js": () => import("../convex/_generated/api.js"),
  "../convex/accounts.ts": () => import("../convex/accounts"),
  "../convex/organizations.ts": () => import("../convex/organizations"),
  "../convex/organizationCreations.ts": () => import("../convex/organizationCreations"),
  "../convex/platformRoles.ts": () => import("../convex/platformRoles"),
};

const NOT_ALLOWED = "This account may not create an organization.";

/** Reads and writes the accountKeys component's signing passkeys, which only its own functions reach. */
const passkeyFixture = {
  insert: mutation({ args: { value: v.any() }, handler: (ctx, { value }) => ctx.db.insert("signingPasskeys", value) }),
  creators: query({
    args: {},
    handler: async (ctx) => Object.fromEntries((await ctx.db.query("signingPasskeys").collect()).map((key) => [key.organizationId, key.createdByAccountId ?? null])),
  }),
};
const passkeys = (name: keyof typeof passkeyFixture) =>
  componentsGeneric().accountKeys.fixture![name] as unknown as FunctionReference<"mutation" | "query", "internal">;

async function accounts(names: ReadonlyArray<string>) {
  const t = convexTest(schema, modules);
  const now = Date.now();
  const created = await t.run(async (ctx) => Promise.all(names.map(async (username) => {
    const accountId = await ctx.db.insert("accounts", { username, webAuthnUserId: `${username}-handle`, createdAt: now });
    const sessionToken = `${username}-session`;
    await ctx.db.insert("sessions", { accountId, tokenHash: await sha256Hex(sessionToken), origin: "browser", createdAt: now, expiresAt: now + 60_000 });
    return { username, accountId, sessionToken };
  })));
  return { t, accounts: created };
}

type Fixture = Awaited<ReturnType<typeof accounts>>;
type Account = Fixture["accounts"][number];

const mayCreate = async (t: Fixture["t"], account: Account) =>
  (await t.query(internal.organizations.creator, { sessionToken: account.sessionToken })).status === "mayCreate";

/** Organizations as production holds them: created and owned by the account the old rule let create them. */
const recordCreator = (t: Fixture["t"], accountId: Id<"accounts">) => t.run(async (ctx) => {
  await ctx.db.insert("organizations", { name: "created-before-roles", createdByAccountId: accountId, ownerAccountId: accountId, convexServer: { hosting: "managed", url: "https://created.convex.cloud", team: 1 } });
  await ctx.db.insert("organizations", { name: "registered-before-roles", seeded: true, ownerAccountId: accountId });
  await ctx.db.insert("organizationCreations", { name: "reserved-before-roles", accountId, projectRequested: false, deploymentRequested: false });
});

test("the deploy gives the admin role to the one account the creator records name, once, and only that account may create organizations", async () => {
  const { t, accounts: [creator, other] } = await accounts(["creator", "other"]);
  await recordCreator(t, creator!.accountId);
  expect(await mayCreate(t, creator!)).toBe(false);

  expect(await t.mutation(internal.platformRoles.grantAdminToRecordedCreator, {})).toEqual({ status: "granted" });
  expect(await mayCreate(t, creator!)).toBe(true);
  expect(await mayCreate(t, other!)).toBe(false);
  await expect(t.mutation(internal.organizationCreations.reserve, { sessionToken: other!.sessionToken, name: "others" })).rejects.toThrow(NOT_ALLOWED);
  expect((await t.mutation(internal.organizationCreations.reserve, { sessionToken: creator!.sessionToken, name: "creators" })).status).toBe("pending");

  // Every later deploy leaves the role where it is, whatever the records say by then.
  await t.run((ctx) => ctx.db.insert("organizations", { name: "others-row", ownerAccountId: other!.accountId }));
  expect(await t.mutation(internal.platformRoles.grantAdminToRecordedCreator, {})).toEqual({ status: "alreadyGranted" });
  expect(await mayCreate(t, other!)).toBe(false);
});

test("records naming no account, or several, give the role to no one", async () => {
  const empty = await accounts(["first", "second"]);
  expect(await empty.t.mutation(internal.platformRoles.grantAdminToRecordedCreator, {})).toEqual({ status: "notGranted", recordedAccounts: 0 });

  const { t, accounts: [first, second] } = await accounts(["first", "second"]);
  await t.run(async (ctx) => {
    await ctx.db.insert("organizations", { name: "firsts", ownerAccountId: first!.accountId });
    await ctx.db.insert("organizations", { name: "seconds", createdByAccountId: second!.accountId, ownerAccountId: second!.accountId });
  });
  expect(await t.mutation(internal.platformRoles.grantAdminToRecordedCreator, {})).toEqual({ status: "notGranted", recordedAccounts: 2 });
  for (const account of [first!, second!]) expect(await mayCreate(t, account)).toBe(false);
});

test("changing the chosen username grants nothing, and an account given the admin's sign-up name gets nothing from it", async () => {
  const { t, accounts: [admin, other] } = await accounts(["admin-sign-up-name", "other"]);
  await recordCreator(t, admin!.accountId);
  await t.mutation(internal.platformRoles.grantAdminToRecordedCreator, {});

  // The other account renames itself, more than once: still no role.
  for (const username of ["renamed-once", "renamed-twice"]) {
    expect(await t.mutation(api.accounts.setUsername, { sessionToken: other!.sessionToken, username })).toEqual({ username });
    expect(await mayCreate(t, other!)).toBe(false);
  }

  // A second account whose sign-up name is exactly the admin's (no function makes one; only a direct write can).
  const sameName = await t.run(async (ctx) => {
    const account = (await ctx.db.get(admin!.accountId))!;
    const accountId = await ctx.db.insert("accounts", { username: account.username, webAuthnUserId: "same-name-handle", createdAt: Date.now() });
    const sessionToken = "same-name-session";
    await ctx.db.insert("sessions", { accountId, tokenHash: await sha256Hex(sessionToken), origin: "browser", createdAt: Date.now(), expiresAt: Date.now() + 60_000 });
    return { username: account.username, accountId, sessionToken };
  });
  expect(await mayCreate(t, sameName)).toBe(false);
  await expect(t.mutation(internal.organizationCreations.reserve, { sessionToken: sameName.sessionToken, name: "same-name" })).rejects.toThrow(NOT_ALLOWED);

  // The admin renaming itself keeps the role.
  await t.mutation(api.accounts.setUsername, { sessionToken: admin!.sessionToken, username: "admin-renamed" });
  expect(await mayCreate(t, admin!)).toBe(true);
});

test("a deploy records the admin as the owner of a registered organization with none, and refuses when several accounts are admins", async () => {
  const { t, accounts: [admin, second] } = await accounts(["admin", "second"]);
  await t.run(async (ctx) => {
    await ctx.db.patch(admin!.accountId, { platformRole: "admin" });
    for (const name of ["jive-sh", "open-empires"]) await ctx.db.insert("organizations", { name, seeded: true });
  });
  await t.mutation(internal.organizations.initializeMemberships, {});
  expect(await t.mutation(internal.organizations.recordRegisteredOwner, { organizationName: "jive-sh" })).toBe(true);
  expect((await t.run((ctx) => ctx.db.query("organizations").withIndex("by_name", (q) => q.eq("name", "jive-sh")).unique()))!.ownerAccountId).toBe(admin!.accountId);

  await t.run((ctx) => ctx.db.patch(second!.accountId, { platformRole: "admin" }));
  await expect(t.mutation(internal.organizations.recordRegisteredOwner, { organizationName: "open-empires" })).rejects.toThrow("2 accounts hold the admin platform role");
  expect((await t.run((ctx) => ctx.db.query("organizations").withIndex("by_name", (q) => q.eq("name", "open-empires")).unique()))!.ownerAccountId).toBeUndefined();
});

test("a signing passkey with no recorded creator gets the admin as its creator from the deploy, and one with a creator keeps it", async () => {
  const { t, accounts: [admin, other] } = await accounts(["admin", "other"]);
  t.registerComponent("accountKeys", accountKeysSchema, {
    "../convex/components/accountKeys/_generated/server.ts": () => import("../convex/components/accountKeys/_generated/server"),
    "../convex/components/accountKeys/_generated/api.ts": () => import("../convex/components/accountKeys/_generated/api"),
    "../convex/components/accountKeys/npmConnection.ts": () => import("../convex/components/accountKeys/npmConnection"),
    "../convex/components/accountKeys/fixture.ts": async () => passkeyFixture,
  });
  const passkey = (organizationId: string, createdByAccountId?: string) => ({
    organizationId, connector: "npm" as const, credentialId: `${organizationId}-credential`, publicKeySpki: "unused", sealedPrivateKey: "unused.unused", keyVersion: 1, createdAt: Date.now(),
    ...(createdByAccountId !== undefined ? { createdByAccountId } : {}),
  });
  await t.mutation(passkeys("insert") as FunctionReference<"mutation", "internal">, { value: passkey("unrecorded") });
  await t.mutation(passkeys("insert") as FunctionReference<"mutation", "internal">, { value: passkey("recorded", other!.accountId) });
  const creators = () => t.query(passkeys("creators") as FunctionReference<"query", "internal">, {});

  // With no admin yet, nothing is recorded.
  expect(await t.mutation(internal.platformRoles.recordSigningPasskeyCreators, {})).toBe(0);
  expect(await creators()).toEqual({ unrecorded: null, recorded: other!.accountId });

  await t.run((ctx) => ctx.db.patch(admin!.accountId, { platformRole: "admin" }));
  expect(await t.mutation(internal.platformRoles.recordSigningPasskeyCreators, {})).toBe(1);
  expect(await creators()).toEqual({ unrecorded: admin!.accountId, recorded: other!.accountId });
  expect(await t.mutation(internal.platformRoles.recordSigningPasskeyCreators, {})).toBe(0);
});
