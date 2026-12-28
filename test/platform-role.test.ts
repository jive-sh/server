import { expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { api, internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import schema from "../convex/schema";
import { sha256Hex } from "../convex/model/tokens";
import { Option } from "effect";
import { firstOf, nthOf, present } from "./support/calls";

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
};

const MANAGED_NEEDS_BILLING = "Managed organizations need billing details, which are coming soon. Create a self-hosted organization meanwhile.";

async function accounts(names: ReadonlyArray<string>) {
  const t = convexTest(schema, modules);
  const now = Date.now();
  const created = await t.run(async (ctx) =>
    Promise.all(
      names.map(async (username) => {
        const accountId = await ctx.db.insert("accounts", { username, webAuthnUserId: `${username}-handle`, createdAt: now });
        const sessionToken = `${username}-session`;
        await ctx.db.insert("sessions", { accountId, tokenHash: await sha256Hex(sessionToken), origin: "browser", createdAt: now, expiresAt: now + 60_000 });
        return { username, accountId, sessionToken };
      }),
    ),
  );
  return { t, first: firstOf(created), second: nthOf(created, 1) };
}

type Fixture = Awaited<ReturnType<typeof accounts>>;
type Account = Fixture["first"];

const makeAdmin = (t: Fixture["t"], accountId: Id<"accounts">) => t.run((ctx) => ctx.db.patch(accountId, { platformRole: "admin" }));

const mayCreateManaged = async (t: Fixture["t"], account: Account) => {
  const creator = await t.query(internal.organizations.creator, { sessionToken: account.sessionToken, name: "any-managed" });
  return creator.status === "signedIn" && Option.isNone(Option.fromNullishOr(creator.managedRefusal));
};

const sampleRepository = (seed: number, name = `repo-${seed}`) => ({
  owner: `owner-${seed}`,
  name,
  immutableId: String(300_000 + seed),
  ownerImmutableId: String(400_000 + seed),
});

const insertSelfHosted = (t: Fixture["t"], account: Account, name: string, seed = 1) =>
  t.mutation(internal.organizations.insert, {
    name,
    convexServer: { hosting: "selfHosted", url: `https://${name}.example` },
    createdByAccountId: account.accountId,
    sessionToken: account.sessionToken,
    repository: sampleRepository(seed, name),
  });

test("any signed-in account creates a self-hosted organization it owns; only an admin may start a managed one", async () => {
  const { t, first: admin, second: other } = await accounts(["admin", "other"]);
  await makeAdmin(t, Option.getOrThrow(Option.fromNullishOr(admin)).accountId);

  const organizationId = await insertSelfHosted(t, Option.getOrThrow(Option.fromNullishOr(other)), "others-self-hosted");
  const row = await present(t.run((ctx) => ctx.db.get(organizationId)));
  expect(row).toMatchObject({
    createdByAccountId: Option.getOrThrow(Option.fromNullishOr(other)).accountId,
    ownerAccountId: Option.getOrThrow(Option.fromNullishOr(other)).accountId,
    convexServer: { hosting: "selfHosted" },
  });
  expect(
    (await t.query(api.organizations.list, { sessionToken: Option.getOrThrow(Option.fromNullishOr(other)).sessionToken })).map(({ name }) => name),
  ).toEqual(["others-self-hosted"]);

  // Managed: refused before any reservation or external call, with the billing message, at every step that could create one.
  await expect(
    t.action(api.organizations.create, {
      sessionToken: Option.getOrThrow(Option.fromNullishOr(other)).sessionToken,
      name: "others-managed",
      convexServer: { hosting: "managed" },
      repository: sampleRepository(2, "others-managed"),
    }),
  ).rejects.toThrow(MANAGED_NEEDS_BILLING);
  await expect(
    t.mutation(internal.organizationCreations.reserve, {
      sessionToken: Option.getOrThrow(Option.fromNullishOr(other)).sessionToken,
      name: "others-managed",
      repository: sampleRepository(2, "others-managed"),
    }),
  ).rejects.toThrow(MANAGED_NEEDS_BILLING);
  await expect(
    t.mutation(internal.organizations.insert, {
      name: "others-managed",
      convexServer: { hosting: "managed", url: "https://others.convex.cloud", team: 1 },
      createdByAccountId: Option.getOrThrow(Option.fromNullishOr(other)).accountId,
      sessionToken: Option.getOrThrow(Option.fromNullishOr(other)).sessionToken,
      repository: sampleRepository(2, "others-managed"),
    }),
  ).rejects.toThrow(MANAGED_NEEDS_BILLING);
  expect(await t.run((ctx) => ctx.db.query("organizationCreations").withIndex("by_creation_time").take(256))).toEqual([]);
  expect(await mayCreateManaged(t, Option.getOrThrow(Option.fromNullishOr(other)))).toBe(false);

  expect(await mayCreateManaged(t, Option.getOrThrow(Option.fromNullishOr(admin)))).toBe(true);
  expect(
    (
      await t.mutation(internal.organizationCreations.reserve, {
        sessionToken: Option.getOrThrow(Option.fromNullishOr(admin)).sessionToken,
        name: "admins-managed",
        repository: sampleRepository(3, "admins-managed"),
      })
    ).status,
  ).toBe("pending");
});

test("a self-hosted organization is created for no one without a live session, nor for another account than the session's", async () => {
  const { t, first, second } = await accounts(["first", "second"]);
  await expect(
    t.action(api.organizations.create, {
      sessionToken: "made-up",
      name: "nobodys",
      convexServer: { hosting: "selfHosted", url: "https://x.example", adminKey: "k" },
      repository: sampleRepository(4, "nobodys"),
    }),
  ).rejects.toThrow("no live session");
  await expect(
    t.mutation(internal.organizations.insert, {
      name: "seconds",
      convexServer: { hosting: "selfHosted", url: "https://x.example" },
      createdByAccountId: Option.getOrThrow(Option.fromNullishOr(second)).accountId,
      sessionToken: Option.getOrThrow(Option.fromNullishOr(first)).sessionToken,
      repository: sampleRepository(5, "seconds"),
    }),
  ).rejects.toThrow();
  expect(await t.run((ctx) => ctx.db.query("organizations").withIndex("by_creation_time").take(256))).toEqual([]);
});

test("changing the chosen username grants no managed creation, and an account given the admin's sign-up name gets nothing from it", async () => {
  const { t, first: admin, second: other } = await accounts(["admin-sign-up-name", "other"]);
  await makeAdmin(t, Option.getOrThrow(Option.fromNullishOr(admin)).accountId);

  // The other account renames itself, more than once: still no role.
  for (const username of ["renamed-once", "renamed-twice"]) {
    expect(await t.mutation(api.accounts.setUsername, { sessionToken: Option.getOrThrow(Option.fromNullishOr(other)).sessionToken, username })).toEqual({
      username,
    });
    expect(await mayCreateManaged(t, Option.getOrThrow(Option.fromNullishOr(other)))).toBe(false);
  }

  // A second account whose sign-up name is exactly the admin's (no function makes one; only a direct write can).
  const sameName = await t.run(async (ctx) => {
    const account = await present(ctx.db.get(Option.getOrThrow(Option.fromNullishOr(admin)).accountId));
    const accountId = await ctx.db.insert("accounts", { username: account.username, webAuthnUserId: "same-name-handle", createdAt: Date.now() });
    const sessionToken = "same-name-session";
    await ctx.db.insert("sessions", {
      accountId,
      tokenHash: await sha256Hex(sessionToken),
      origin: "browser",
      createdAt: Date.now(),
      expiresAt: Date.now() + 60_000,
    });
    return { username: account.username, accountId, sessionToken };
  });
  expect(await mayCreateManaged(t, sameName)).toBe(false);
  await expect(
    t.mutation(internal.organizationCreations.reserve, {
      sessionToken: sameName.sessionToken,
      name: "same-name",
      repository: sampleRepository(6, "same-name"),
    }),
  ).rejects.toThrow(MANAGED_NEEDS_BILLING);

  // The admin renaming itself keeps the role.
  await t.mutation(api.accounts.setUsername, { sessionToken: Option.getOrThrow(Option.fromNullishOr(admin)).sessionToken, username: "admin-renamed" });
  expect(await mayCreateManaged(t, Option.getOrThrow(Option.fromNullishOr(admin)))).toBe(true);
});

test("a deploy records the admin as the owner of a registered organization with none, and refuses when several accounts are admins", async () => {
  const { t, first: admin, second } = await accounts(["admin", "second"]);
  await t.run(async (ctx) => {
    await ctx.db.patch(Option.getOrThrow(Option.fromNullishOr(admin)).accountId, { platformRole: "admin" });
    for (const name of ["jive-sh", "open-empires"]) await ctx.db.insert("organizations", { name, seeded: true });
  });
  await t.mutation(internal.organizations.initializeMemberships, {});
  expect(await t.mutation(internal.organizations.recordRegisteredOwner, { organizationName: "jive-sh" })).toBe(true);
  expect(
    Option.getOrThrow(
      Option.fromNullishOr(
        (
          await present(
            t.run((ctx) =>
              ctx.db
                .query("organizations")
                .withIndex("by_name", (q) => q.eq("name", "jive-sh"))
                .unique(),
            ),
          )
        ).ownerAccountId,
      ),
    ),
  ).toBe(Option.getOrThrow(Option.fromNullishOr(admin)).accountId);

  await t.run((ctx) => ctx.db.patch(Option.getOrThrow(Option.fromNullishOr(second)).accountId, { platformRole: "admin" }));
  await expect(t.mutation(internal.organizations.recordRegisteredOwner, { organizationName: "open-empires" })).rejects.toThrow(
    "2 accounts hold the admin platform role",
  );
  expect(
    Option.fromNullishOr(
      (
        await present(
          t.run((ctx) =>
            ctx.db
              .query("organizations")
              .withIndex("by_name", (q) => q.eq("name", "open-empires"))
              .unique(),
          ),
        )
      ).ownerAccountId,
    ),
  ).toEqual(Option.none());
});
