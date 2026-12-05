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
 * Any signed-in account may create a self-hosted organization; a managed one, whose Convex deployment Jive pays for,
 * only an account holding the `admin` platform role (`model/platformRole.ts`), until billing details exist. No name an
 * account has, chose or was given at sign-up grants the role.
 */

const modules = {
  "../convex/_generated/api.js": () => import("../convex/_generated/api.js"),
  "../convex/accounts.ts": () => import("../convex/accounts"),
  "../convex/organizations.ts": () => import("../convex/organizations"),
  "../convex/organizationCreations.ts": () => import("../convex/organizationCreations"),
  "../convex/platformRoles.ts": () => import("../convex/platformRoles"),
};

const MANAGED_NEEDS_BILLING = "Managed organizations need billing details, which are coming soon. Create a self-hosted organization meanwhile.";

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

const makeAdmin = (t: Fixture["t"], accountId: Id<"accounts">) => t.run((ctx) => ctx.db.patch(accountId, { platformRole: "admin" }));

const mayCreateManaged = async (t: Fixture["t"], account: Account) => {
  const creator = await t.query(internal.organizations.creator, { sessionToken: account.sessionToken, name: "any-managed" });
  return creator.status === "signedIn" && creator.managedRefusal === null;
};

const insertSelfHosted = (t: Fixture["t"], account: Account, name: string) =>
  t.mutation(internal.organizations.insert, { name, convexServer: { hosting: "selfHosted", url: `https://${name}.example` }, createdByAccountId: account.accountId, sessionToken: account.sessionToken });

test("any signed-in account creates a self-hosted organization it owns; only an admin may start a managed one", async () => {
  const { t, accounts: [admin, other] } = await accounts(["admin", "other"]);
  await makeAdmin(t, admin!.accountId);

  const organizationId = await insertSelfHosted(t, other!, "others-self-hosted");
  const row = await t.run((ctx) => ctx.db.get(organizationId));
  expect(row).toMatchObject({ createdByAccountId: other!.accountId, ownerAccountId: other!.accountId, convexServer: { hosting: "selfHosted" } });
  expect((await t.query(api.organizations.list, { sessionToken: other!.sessionToken })).map(({ name }) => name)).toEqual(["others-self-hosted"]);

  // Managed: refused before any reservation or external call, with the billing message, at every step that could create one.
  await expect(t.action(api.organizations.create, { sessionToken: other!.sessionToken, name: "others-managed", convexServer: { hosting: "managed" } })).rejects.toThrow(MANAGED_NEEDS_BILLING);
  await expect(t.mutation(internal.organizationCreations.reserve, { sessionToken: other!.sessionToken, name: "others-managed" })).rejects.toThrow(MANAGED_NEEDS_BILLING);
  await expect(t.mutation(internal.organizations.insert, { name: "others-managed", convexServer: { hosting: "managed", url: "https://others.convex.cloud", team: 1 }, createdByAccountId: other!.accountId, sessionToken: other!.sessionToken })).rejects.toThrow(MANAGED_NEEDS_BILLING);
  expect(await t.run((ctx) => ctx.db.query("organizationCreations").collect())).toEqual([]);
  expect(await mayCreateManaged(t, other!)).toBe(false);

  expect(await mayCreateManaged(t, admin!)).toBe(true);
  expect((await t.mutation(internal.organizationCreations.reserve, { sessionToken: admin!.sessionToken, name: "admins-managed" })).status).toBe("pending");
});

test("a self-hosted organization is created for no one without a live session, nor for another account than the session's", async () => {
  const { t, accounts: [first, second] } = await accounts(["first", "second"]);
  await expect(t.action(api.organizations.create, { sessionToken: "made-up", name: "nobodys", convexServer: { hosting: "selfHosted", url: "https://x.example", adminKey: "k" } })).rejects.toThrow("no live session");
  await expect(t.mutation(internal.organizations.insert, { name: "seconds", convexServer: { hosting: "selfHosted", url: "https://x.example" }, createdByAccountId: second!.accountId, sessionToken: first!.sessionToken })).rejects.toThrow();
  expect(await t.run((ctx) => ctx.db.query("organizations").collect())).toEqual([]);
});

test("changing the chosen username grants no managed creation, and an account given the admin's sign-up name gets nothing from it", async () => {
  const { t, accounts: [admin, other] } = await accounts(["admin-sign-up-name", "other"]);
  await makeAdmin(t, admin!.accountId);

  // The other account renames itself, more than once: still no role.
  for (const username of ["renamed-once", "renamed-twice"]) {
    expect(await t.mutation(api.accounts.setUsername, { sessionToken: other!.sessionToken, username })).toEqual({ username });
    expect(await mayCreateManaged(t, other!)).toBe(false);
  }

  // A second account whose sign-up name is exactly the admin's (no function makes one; only a direct write can).
  const sameName = await t.run(async (ctx) => {
    const account = (await ctx.db.get(admin!.accountId))!;
    const accountId = await ctx.db.insert("accounts", { username: account.username, webAuthnUserId: "same-name-handle", createdAt: Date.now() });
    const sessionToken = "same-name-session";
    await ctx.db.insert("sessions", { accountId, tokenHash: await sha256Hex(sessionToken), origin: "browser", createdAt: Date.now(), expiresAt: Date.now() + 60_000 });
    return { username: account.username, accountId, sessionToken };
  });
  expect(await mayCreateManaged(t, sameName)).toBe(false);
  await expect(t.mutation(internal.organizationCreations.reserve, { sessionToken: sameName.sessionToken, name: "same-name" })).rejects.toThrow(MANAGED_NEEDS_BILLING);

  // The admin renaming itself keeps the role.
  await t.mutation(api.accounts.setUsername, { sessionToken: admin!.sessionToken, username: "admin-renamed" });
  expect(await mayCreateManaged(t, admin!)).toBe(true);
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
