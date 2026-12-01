import { ConvexError, v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import { internalMutation, mutation, query, type DatabaseReader, type DatabaseWriter } from "./_generated/server";
import { membershipOf, NOT_A_MEMBER } from "./model/organizationMembership";
import { NOT_SIGNED_IN, resolveAndExtendSession, resolveSession } from "./model/sessions";
import { accountShownAs, usernameOf } from "./model/usernames";

/**
 * An organization's users: the accounts with a membership in it, each an owner or a member. Every call acts for the
 * account of the session it presents and names the organization. A member reads the list; only an owner changes it,
 * decided from the membership inside the transaction that writes. An account with no membership is told the same about
 * an organization that exists as about one that doesn't. An organization always keeps an owner.
 */

const role = v.union(v.literal("owner"), v.literal("member"));
type Role = "owner" | "member";

const NOT_AN_OWNER = "Only an owner of this organization may change its users.";
const LAST_OWNER = "An organization keeps at least one owner.";

/** What a caller may do: their own membership, in the organization they name. */
interface Membership {
  readonly account: Doc<"accounts">;
  readonly organization: Doc<"organizations">;
  readonly role: Role;
}

/** The caller's membership, or a refusal that doesn't say whether the organization exists. */
async function memberOf(db: DatabaseReader, input: { readonly session: Doc<"sessions"> | null; readonly name: string }): Promise<Membership> {
  const account = input.session === null ? null : await db.get(input.session.accountId);
  if (account === null) throw new ConvexError(NOT_SIGNED_IN);
  const organization = await db.query("organizations").withIndex("by_name", (q) => q.eq("name", input.name)).unique();
  const membership = organization === null ? null : await membershipOf(db, organization._id, account._id);
  if (organization === null || membership === null) throw new ConvexError(NOT_A_MEMBER);
  return { account, organization, role: membership.role };
}

/** The caller, as an owner, and the membership of the user they name. Extends the session: it is a use. */
async function ownerChanging(db: DatabaseWriter, input: { readonly sessionToken: string; readonly name: string }): Promise<Membership> {
  const caller = await memberOf(db, { session: await resolveAndExtendSession(db, input.sessionToken), name: input.name });
  if (caller.role !== "owner") throw new ConvexError(NOT_AN_OWNER);
  return caller;
}

const typedUsername = (typed: string): string => typed.trim().toLowerCase();

const membershipsOf = (db: DatabaseReader, organizationId: Id<"organizations">) =>
  db.query("organizationMemberships").withIndex("by_organization_and_account", (q) => q.eq("organizationId", organizationId)).collect();

/** The membership of the user named, in the caller's organization. Owner rows are read here, so two owners can't both leave. */
async function userNamed(db: DatabaseReader, input: { readonly organization: Doc<"organizations">; readonly typed: string }) {
  const username = typedUsername(input.typed);
  const account = await accountShownAs(db, username);
  const membership = account === null ? null : await membershipOf(db, input.organization._id, account._id);
  if (membership === null) throw new ConvexError(`${username} is not a user of this organization.`);
  return membership;
}

/** Refuses when `without` is the only owner the organization has. */
async function keepsAnOwner(db: DatabaseReader, without: Doc<"organizationMemberships">): Promise<void> {
  const owners = (await membershipsOf(db, without.organizationId)).filter((membership) => membership.role === "owner");
  if (owners.length === 1 && owners[0]!._id === without._id) throw new ConvexError(LAST_OWNER);
}

/** The organization's users as the caller sees them, owners first: each one's current username and role, and which is the caller. */
export const list = query({
  args: { sessionToken: v.string(), name: v.string() },
  returns: v.object({ role, users: v.array(v.object({ username: v.string(), role, you: v.boolean() })) }),
  handler: async (ctx, { sessionToken, name }) => {
    const caller = await memberOf(ctx.db, { session: await resolveSession(ctx.db, sessionToken), name });
    const users = await Promise.all((await membershipsOf(ctx.db, caller.organization._id)).map(async (membership) => {
      const account = await ctx.db.get(membership.accountId);
      return account === null ? [] : [{ username: usernameOf(account), role: membership.role, you: account._id === caller.account._id }];
    }));
    const byRole = (one: Role) => (one === "owner" ? 0 : 1);
    return { role: caller.role, users: users.flat().sort((a, b) => byRole(a.role) - byRole(b.role) || a.username.localeCompare(b.username)) };
  },
});

/** Adds the account shown as that exact username. */
export const add = mutation({
  args: { sessionToken: v.string(), name: v.string(), username: v.string(), role },
  returns: v.null(),
  handler: async (ctx, { sessionToken, name, username: typed, role }) => {
    const { organization } = await ownerChanging(ctx.db, { sessionToken, name });
    const username = typedUsername(typed);
    const account = await accountShownAs(ctx.db, username);
    if (account === null) throw new ConvexError(`No account has the username ${username}.`);
    if (await membershipOf(ctx.db, organization._id, account._id) !== null) throw new ConvexError(`${username} is already a user of this organization.`);
    await ctx.db.insert("organizationMemberships", { organizationId: organization._id, accountId: account._id, role });
    return null;
  },
});

/** Makes a user an owner or a member. */
export const setRole = mutation({
  args: { sessionToken: v.string(), name: v.string(), username: v.string(), role },
  returns: v.null(),
  handler: async (ctx, { sessionToken, name, username, role }) => {
    const { organization } = await ownerChanging(ctx.db, { sessionToken, name });
    const membership = await userNamed(ctx.db, { organization, typed: username });
    if (role !== "owner") await keepsAnOwner(ctx.db, membership);
    await ctx.db.patch(membership._id, { role });
    return null;
  },
});

/** Removes a user; their next call for this organization is refused. */
export const remove = mutation({
  args: { sessionToken: v.string(), name: v.string(), username: v.string() },
  returns: v.null(),
  handler: async (ctx, { sessionToken, name, username }) => {
    const { organization } = await ownerChanging(ctx.db, { sessionToken, name });
    const membership = await userNamed(ctx.db, { organization, typed: username });
    await keepsAnOwner(ctx.db, membership);
    await ctx.db.delete(membership._id);
    return null;
  },
});

/** Administrative membership changes, internal only: no account can grant itself access. */
export const set = internalMutation({
  args: { organizationId: v.id("organizations"), accountId: v.id("accounts"), role: v.union(v.literal("owner"), v.literal("member"), v.null()) },
  returns: v.null(),
  handler: async (ctx, { organizationId, accountId, role }) => {
    if (await ctx.db.get(organizationId) === null || await ctx.db.get(accountId) === null) throw new Error("Organization or account unavailable.");
    const existing = await ctx.db.query("organizationMemberships").withIndex("by_organization_and_account", (q) => q.eq("organizationId", organizationId).eq("accountId", accountId)).unique();
    if (role === null) {
      if (existing !== null) await ctx.db.delete(existing._id);
    } else if (existing === null) await ctx.db.insert("organizationMemberships", { organizationId, accountId, role });
    else await ctx.db.patch(existing._id, { role });
    await ctx.db.patch(organizationId, { membershipsInitialized: true });
    return null;
  },
});
