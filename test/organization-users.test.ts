import { describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { api, internal } from "../convex/_generated/api";
import schema from "../convex/schema";
import { sha256Hex } from "../convex/model/tokens";
import { Array as Arr, Option } from "effect";
import { refusal } from "./support/calls";

/**
 * An organization's users (`convex/organizationMemberships.ts`): who may read the list, who may change it, that an account
 * outside the organization learns nothing, and that an organization always keeps an owner.
 */

const modules = {
  "../convex/_generated/api.js": () => import("../convex/_generated/api.js"),
  "../convex/organizations.ts": () => import("../convex/organizations"),
  "../convex/organizationMemberships.ts": () => import("../convex/organizationMemberships"),
  "../convex/accounts.ts": () => import("../convex/accounts"),
};

const UNAVAILABLE = "This organization is unavailable to this account.";
const NOT_AN_OWNER = "Only an owner of this organization may change its users.";
const LAST_OWNER = "An organization keeps at least one owner.";

/** An organization "acme" with an owner, a member and an outsider, and an organization "other" the outsider owns. */
async function fixture() {
  const t = convexTest(schema, modules);
  const token = (username: string) => `session-${username}`;
  const ids = await t.run(async (ctx) => {
    const ids: Record<string, Awaited<ReturnType<typeof ctx.db.insert<"accounts">>>> = {};
    for (const username of ["owner", "member", "outsider", "newcomer"]) {
      const accountId = await ctx.db.insert("accounts", { username, webAuthnUserId: username, createdAt: Date.now() });
      await ctx.db.insert("sessions", {
        accountId,
        tokenHash: await sha256Hex(token(username)),
        origin: "browser",
        createdAt: Date.now(),
        expiresAt: Date.now() + 60_000,
      });
      ids[username] = accountId;
    }
    const acme = await ctx.db.insert("organizations", { name: "acme", seeded: true, membershipsInitialized: true });
    const other = await ctx.db.insert("organizations", { name: "other", seeded: true, membershipsInitialized: true });
    await ctx.db.insert("organizationMemberships", { organizationId: acme, accountId: Option.getOrThrow(Option.fromNullishOr(ids["owner"])), role: "owner" });
    await ctx.db.insert("organizationMemberships", { organizationId: acme, accountId: Option.getOrThrow(Option.fromNullishOr(ids["member"])), role: "member" });
    await ctx.db.insert("organizationMemberships", {
      organizationId: other,
      accountId: Option.getOrThrow(Option.fromNullishOr(ids["outsider"])),
      role: "owner",
    });
    return ids;
  });
  const accountIdOf = (username: string) => Option.getOrThrow(Option.fromNullishOr(ids[username]));
  const as = (username: string) => ({
    list: (name = "acme") => t.query(api.organizationMemberships.list, { sessionToken: token(username), name }),
    add: (who: string, role: "owner" | "member" = "member", name = "acme") =>
      t.mutation(api.organizationMemberships.add, { sessionToken: token(username), name, username: who, role }),
    setRole: (who: string, role: "owner" | "member", name = "acme") =>
      t.mutation(api.organizationMemberships.setRole, { sessionToken: token(username), name, username: who, role }),
    remove: (who: string, name = "acme") => t.mutation(api.organizationMemberships.remove, { sessionToken: token(username), name, username: who }),
    organizations: async () => (await t.query(api.organizations.list, { sessionToken: token(username) })).map(({ name }) => name),
  });
  const rows = () => t.run(async (ctx) => (await ctx.db.query("organizationMemberships").withIndex("by_creation_time").take(256)).length);
  return { t, as, accountIdOf, rows, token };
}

describe("who reads the list", () => {
  test("a member and an owner read it, owners first, each told their own role and which row is them", async () => {
    const { as, accountIdOf } = await fixture();
    expect(await as("owner").list()).toEqual({
      role: "owner",
      users: [
        { accountId: accountIdOf("owner"), username: "owner", role: "owner", you: true },
        { accountId: accountIdOf("member"), username: "member", role: "member", you: false },
      ],
    });
    expect(await as("member").list()).toEqual({
      role: "member",
      users: [
        { accountId: accountIdOf("owner"), username: "owner", role: "owner", you: false },
        { accountId: accountIdOf("member"), username: "member", role: "member", you: true },
      ],
    });
  });

  test("an account outside it is told the same as about an organization that doesn't exist, by every call, and nothing changes", async () => {
    const { as, rows } = await fixture();
    const before = await rows();
    for (const name of ["acme", "no-such-organization"]) {
      expect(await refusal(as("outsider").list(name))).toBe(UNAVAILABLE);
      expect(await refusal(as("outsider").add("newcomer", "owner", name))).toBe(UNAVAILABLE);
      expect(await refusal(as("outsider").setRole("owner", "member", name))).toBe(UNAVAILABLE);
      expect(await refusal(as("outsider").remove("owner", name))).toBe(UNAVAILABLE);
    }
    expect(await rows()).toBe(before);
  });

  test("a dead, unknown or expired session is refused by every call, before anything is read", async () => {
    const { t, as, rows } = await fixture();
    await t.run(async (ctx) => {
      for (const session of await ctx.db.query("sessions").withIndex("by_creation_time").take(256)) await ctx.db.patch(session._id, { expiresAt: 0 });
    });
    const before = await rows();
    const signedOut = "The session token opens no live session. Sign in again.";
    for (const call of [as("owner").list(), as("owner").add("newcomer"), as("owner").setRole("member", "owner"), as("owner").remove("member")])
      expect(await refusal(call)).toBe(signedOut);
    expect(await refusal(t.query(api.organizationMemberships.list, { sessionToken: "jive_made_up", name: "acme" }))).toBe(signedOut);
    expect(await rows()).toBe(before);
  });
});

describe("who changes it", () => {
  test("a member changes nothing: not the list, not a role, not their own", async () => {
    const { as, rows } = await fixture();
    const before = await rows();
    expect(await refusal(as("member").add("newcomer"))).toBe(NOT_AN_OWNER);
    expect(await refusal(as("member").add("newcomer", "owner"))).toBe(NOT_AN_OWNER);
    expect(await refusal(as("member").setRole("member", "owner"))).toBe(NOT_AN_OWNER);
    expect(await refusal(as("member").setRole("owner", "member"))).toBe(NOT_AN_OWNER);
    expect(await refusal(as("member").remove("owner"))).toBe(NOT_AN_OWNER);
    expect(await refusal(as("member").remove("member"))).toBe(NOT_AN_OWNER);
    expect(await rows()).toBe(before);
  });

  test("an owner adds an account by the exact username it is shown as: it sees the organization, and no other", async () => {
    const { as, accountIdOf } = await fixture();
    expect(await as("owner").add("  NewComer ", "member")).toEqual({ accountId: accountIdOf("newcomer"), username: "newcomer" });
    expect((await as("owner").list()).users).toEqual([
      { accountId: accountIdOf("owner"), username: "owner", role: "owner", you: true },
      { accountId: accountIdOf("member"), username: "member", role: "member", you: false },
      { accountId: accountIdOf("newcomer"), username: "newcomer", role: "member", you: false },
    ]);
    expect(await as("newcomer").organizations()).toEqual(["acme"]);
    expect(await as("owner").organizations()).toEqual(["acme"]);
  });

  test("an unknown username, part of one, or a name an account no longer has is refused, and the caller learns nothing more", async () => {
    const { t, as } = await fixture();
    for (const typed of ["newcome", "newcomers", "", "nobody"]) expect(await refusal(as("owner").add(typed))).toBe(`No account has the username ${typed}.`);
    await t.mutation(api.accounts.setUsername, { sessionToken: "session-newcomer", username: "renamed" });
    expect(await refusal(as("owner").add("newcomer"))).toBe("No account has the username newcomer.");
    await as("owner").add("renamed");
    expect((await as("owner").list()).users.map(({ username }) => username)).toContain("renamed");
  });

  test("a user already in it is refused, and their role isn't changed by adding them again", async () => {
    const { as } = await fixture();
    expect(await refusal(as("owner").add("member", "owner"))).toBe("member is already a user of this organization.");
    expect(Option.getOrThrow(Arr.findFirst((await as("owner").list()).users, ({ username }) => username === "member")).role).toBe("member");
  });

  test("an owner's change of role and removal act on the user named; someone who isn't a user is refused", async () => {
    const { as } = await fixture();
    await as("owner").setRole("member", "owner");
    expect((await as("member").list()).role).toBe("owner");
    await as("owner").setRole("member", "member");
    expect((await as("member").list()).role).toBe("member");
    expect(await refusal(as("owner").setRole("outsider", "owner"))).toBe("outsider is not a user of this organization.");
    expect(await refusal(as("owner").remove("nobody"))).toBe("nobody is not a user of this organization.");
    await as("owner").remove("member");
    expect((await as("owner").list()).users.map(({ username }) => username)).toEqual(["owner"]);
    expect(await refusal(as("member").list())).toBe(UNAVAILABLE);
    expect(await as("member").organizations()).toEqual([]);
  });

  test("an owner of one organization changes nothing in another they don't belong to", async () => {
    const { as } = await fixture();
    expect(await refusal(as("owner").add("newcomer", "owner", "other"))).toBe(UNAVAILABLE);
    expect(await refusal(as("outsider").add("newcomer", "owner", "acme"))).toBe(UNAVAILABLE);
    await as("outsider").add("newcomer", "member", "other");
    expect(await as("newcomer").organizations()).toEqual(["other"]);
  });
});

describe("the last owner", () => {
  test("can't be removed or demoted, by themself or by anyone", async () => {
    const { as, rows } = await fixture();
    const before = await rows();
    expect(await refusal(as("owner").remove("owner"))).toBe(LAST_OWNER);
    expect(await refusal(as("owner").setRole("owner", "member"))).toBe(LAST_OWNER);
    await as("owner").setRole("owner", "owner");
    expect(await rows()).toBe(before);
    expect((await as("owner").list()).role).toBe("owner");
  });

  test("a second owner may demote or remove the first, who may also leave", async () => {
    const { as } = await fixture();
    await as("owner").setRole("member", "owner");
    await as("member").setRole("owner", "member");
    expect((await as("owner").list()).role).toBe("member");
    expect(await refusal(as("owner").remove("member"))).toBe(NOT_AN_OWNER);
    expect(await refusal(as("member").remove("member"))).toBe(LAST_OWNER);
    await as("member").setRole("owner", "owner");
    await as("member").remove("member");
    expect(await as("member").organizations()).toEqual([]);
    expect((await as("owner").list()).users.map(({ username }) => username)).toEqual(["owner"]);
  });

  test("leaving and being removed keep one owner even when two owners act one after another", async () => {
    const { as } = await fixture();
    await as("owner").setRole("member", "owner");
    await as("owner").remove("owner");
    expect(await refusal(as("member").remove("member"))).toBe(LAST_OWNER);
    expect(await refusal(as("owner").list())).toBe(UNAVAILABLE);
  });
});

test("a removed user keeps nothing, and adding them again gives only what the new role is", async () => {
  const { as, t } = await fixture();
  await as("owner").add("newcomer", "owner");
  await as("owner").remove("newcomer");
  expect(await as("newcomer").organizations()).toEqual([]);
  await as("owner").add("newcomer", "member");
  expect((await as("newcomer").list()).role).toBe("member");
  expect(await refusal(as("newcomer").remove("owner"))).toBe(NOT_AN_OWNER);
  // The internal call stays internal: no public call sets a role the caller chooses without being an owner.
  expect((await t.action(internal.organizations.membershipCounts, {})).withoutOwner).toBe(0);
});
