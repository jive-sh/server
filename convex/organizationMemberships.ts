import { ConvexError, v } from "convex/values";
import type { Scheduler } from "convex/server";
import { Array as Arr, Option } from "effect";
import type { Doc, Id } from "./_generated/dataModel";
import { internalMutation, mutation, query, type DatabaseReader, type DatabaseWriter } from "./_generated/server";
import { everyDocument } from "./model/documents";
import { memberOf, type Membership } from "./model/memberOrganization";
import { membershipIn } from "./model/organizationMembership";
import { extendedSession, liveSession } from "./model/sessions";
import { enqueueMemberAdded, enqueueMemberRemoved, syncCtxOf } from "./model/sessionSync";
import { accountShowing, usernameOf } from "./model/usernames";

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

/** The caller, as an owner, and the membership of the user they name. Extends the session: it is a use. */
async function ownerChanging(
  db: DatabaseWriter,
  input: { readonly sessionToken: string; readonly name: string; readonly scheduler: Scheduler },
): Promise<Membership> {
  const caller = await memberOf(db, { maybeSession: await extendedSession(db, input.sessionToken, Option.some(input.scheduler)), name: input.name });
  if (caller.role !== "owner") throw new ConvexError(NOT_AN_OWNER);
  return caller;
}

const typedUsername = (typed: string): string => typed.trim().toLowerCase();

/** Every membership of the organization, or a refusal when there are more than `everyDocument` reads at once, so an owner never takes part of the list for all of it. */
const membershipsOf = (db: DatabaseReader, organizationId: Id<"organizations">) =>
  everyDocument(
    db.query("organizationMemberships").withIndex("by_organization_and_account", (q) => q.eq("organizationId", organizationId)),
    "users of this organization",
  );

/** The membership of the user named, in the caller's organization. */
async function userNamed(
  db: DatabaseReader,
  input: { readonly organization: Doc<"organizations">; readonly typed: string },
): Promise<Doc<"organizationMemberships">> {
  const username = typedUsername(input.typed);
  const notAUser = () => new ConvexError(`${username} is not a user of this organization.`);
  const account = Option.getOrThrowWith(await accountShowing(db, username), notAUser);
  return Option.getOrThrowWith(await membershipIn(db, input.organization._id, account._id), notAUser);
}

/** Refuses when `without` is the only owner the organization has. Two owner rows show whether there is another, and reading them keeps two owners from both leaving at once. */
async function keepsAnOwner(db: DatabaseReader, without: Doc<"organizationMemberships">): Promise<void> {
  const owners = await db
    .query("organizationMemberships")
    .withIndex("by_organization_and_role", (q) => q.eq("organizationId", without.organizationId).eq("role", "owner"))
    .take(2);
  if (owners.length === 1 && owners.some(({ _id }) => _id === without._id)) throw new ConvexError(LAST_OWNER);
}

/** The organization's users as the caller sees them, owners first: each one's current username and role, and which is the caller. */
export const list = query({
  args: { sessionToken: v.string(), name: v.string() },
  returns: v.object({ role, users: v.array(v.object({ accountId: v.id("accounts"), username: v.string(), role, you: v.boolean() })) }),
  handler: async (ctx, { sessionToken, name }) => {
    const caller = await memberOf(ctx.db, { maybeSession: await liveSession(ctx.db, sessionToken), name });
    const users = await Promise.all(
      (await membershipsOf(ctx.db, caller.organization._id)).map(async (membership) =>
        Option.map(Option.fromNullOr(await ctx.db.get(membership.accountId)), (account) => ({
          accountId: account._id,
          username: usernameOf(account),
          role: membership.role,
          you: account._id === caller.account._id,
        })),
      ),
    );
    const byRole = (one: Role) => (one === "owner" ? 0 : 1);
    return { role: caller.role, users: Arr.getSomes(users).sort((a, b) => byRole(a.role) - byRole(b.role) || a.username.localeCompare(b.username)) };
  },
});

/** Adds the account shown as that exact username. */
export const add = mutation({
  args: { sessionToken: v.string(), name: v.string(), username: v.string(), role },
  returns: v.object({ accountId: v.id("accounts"), username: v.string() }),
  handler: async (ctx, { sessionToken, name, username: typed, role }) => {
    const { organization } = await ownerChanging(ctx.db, { sessionToken, name, scheduler: ctx.scheduler });
    const username = typedUsername(typed);
    const account = Option.getOrThrowWith(await accountShowing(ctx.db, username), () => new ConvexError(`No account has the username ${username}.`));
    if (Option.isSome(await membershipIn(ctx.db, organization._id, account._id))) throw new ConvexError(`${username} is already a user of this organization.`);
    await ctx.db.insert("organizationMemberships", { organizationId: organization._id, accountId: account._id, role });
    await enqueueMemberAdded(syncCtxOf(ctx), { organizationId: organization._id, accountId: account._id });
    return { accountId: account._id, username };
  },
});

/** Makes a user an owner or a member. */
export const setRole = mutation({
  args: { sessionToken: v.string(), name: v.string(), username: v.string(), role },
  returns: v.null(),
  handler: async (ctx, { sessionToken, name, username, role }) => {
    const { organization } = await ownerChanging(ctx.db, { sessionToken, name, scheduler: ctx.scheduler });
    const membership = await userNamed(ctx.db, { organization, typed: username });
    if (role !== "owner") await keepsAnOwner(ctx.db, membership);
    await ctx.db.patch(membership._id, { role });
  },
});

/** Removes a user; their next call for this organization is refused. */
export const remove = mutation({
  args: { sessionToken: v.string(), name: v.string(), username: v.string() },
  returns: v.null(),
  handler: async (ctx, { sessionToken, name, username }) => {
    const { organization } = await ownerChanging(ctx.db, { sessionToken, name, scheduler: ctx.scheduler });
    const membership = await userNamed(ctx.db, { organization, typed: username });
    await keepsAnOwner(ctx.db, membership);
    await ctx.db.delete(membership._id);
    await enqueueMemberRemoved(syncCtxOf(ctx), { organizationId: organization._id, accountId: membership.accountId, revokedAt: Date.now() });
  },
});

/** Administrative membership changes, internal only: no account can grant itself access. A null role takes the membership away. */
export const set = internalMutation({
  args: { organizationId: v.id("organizations"), accountId: v.id("accounts"), role: v.union(v.literal("owner"), v.literal("member"), v.null()) },
  returns: v.null(),
  handler: async (ctx, { organizationId, accountId, ...asked }) => {
    const [maybeOrganization, maybeAccount] = [Option.fromNullOr(await ctx.db.get(organizationId)), Option.fromNullOr(await ctx.db.get(accountId))];
    if (Option.isNone(maybeOrganization) || Option.isNone(maybeAccount)) throw new Error("Organization or account unavailable.");
    const maybeRole = Option.fromNullOr(asked.role);
    const maybeExisting = await membershipIn(ctx.db, organizationId, accountId);
    if (Option.isNone(maybeRole)) {
      if (Option.isSome(maybeExisting)) {
        await ctx.db.delete(maybeExisting.value._id);
        await enqueueMemberRemoved(syncCtxOf(ctx), { organizationId, accountId, revokedAt: Date.now() });
      }
    } else if (Option.isNone(maybeExisting)) {
      await ctx.db.insert("organizationMemberships", { organizationId, accountId, role: maybeRole.value });
      await enqueueMemberAdded(syncCtxOf(ctx), { organizationId, accountId });
    } else await ctx.db.patch(maybeExisting.value._id, { role: maybeRole.value });
    await ctx.db.patch(organizationId, { membershipsInitialized: true });
  },
});
