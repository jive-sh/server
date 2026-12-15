import { ConvexError, v } from "convex/values";
import { mutation, query } from "./_generated/server";
import { accountPreferenceFields, accountPreferences } from "./model/accountPreferences";
import { accountOfSession } from "./model/organizationOwner";
import { NOT_SIGNED_IN, resolveAndExtendSession, resolveSession } from "./model/sessions";
import { setUsername as storeUsername, usernameOf } from "./model/usernames";

/**
 * The signed-in person's account and passkeys, and when the presented session ends unless it is used before then
 * (`sessionExpiresAt`: each use moves it, so a copy a client kept from sign-in goes stale); null when the session
 * token opens no live session. A query, so asking does not extend the session.
 */
export const me = query({
  args: { sessionToken: v.string() },
  returns: v.union(v.null(), v.object({
    username: v.string(),
    createdAt: v.number(),
    sessionExpiresAt: v.number(),
    passkeys: v.array(v.object({ credentialId: v.string(), createdAt: v.number() })),
  })),
  handler: async (ctx, { sessionToken }) => {
    const session = await resolveSession(ctx.db, sessionToken);
    if (session === null) return null;
    const account = await ctx.db.get(session.accountId);
    if (account === null) return null;
    const passkeys = await ctx.db.query("passkeys").withIndex("by_account", (q) => q.eq("accountId", account._id)).collect();
    return {
      username: usernameOf(account),
      createdAt: account.createdAt,
      sessionExpiresAt: session.expiresAt,
      passkeys: passkeys.map((passkey) => ({ credentialId: passkey.credentialId, createdAt: passkey.createdAt })),
    };
  },
});

/** Sets what the account is shown as. Nobody else can have the name, then or after the account changes it again. */
export const setUsername = mutation({
  args: { sessionToken: v.string(), username: v.string() },
  returns: v.object({ username: v.string() }),
  handler: async (ctx, { sessionToken, username }) => {
    const session = await resolveAndExtendSession(ctx.db, sessionToken);
    const account = session === null ? null : await ctx.db.get(session.accountId);
    if (account === null) throw new ConvexError(NOT_SIGNED_IN);
    return { username: await storeUsername(ctx.db, { account, typed: username }) };
  },
});

// Keep the installed clients' wire format until they no longer call either function.
const legacyGitIdentity = v.object({
  gitUsername: v.union(v.string(), v.null()),
  gitEmail: v.union(v.string(), v.null()),
});

/** Older CLIs treat a null pair as an unset identity. Never return a retained name or email. */
export const gitIdentity = query({
  args: { sessionToken: v.string() },
  returns: legacyGitIdentity,
  handler: async (ctx, { sessionToken }) => {
    if (await accountOfSession(ctx.db, sessionToken) === null) throw new ConvexError(NOT_SIGNED_IN);
    return { gitUsername: null, gitEmail: null };
  },
});

/** A stale editor must not report success for a change that cannot take effect. */
export const setGitIdentity = mutation({
  args: {
    sessionToken: v.string(),
    gitUsername: v.optional(v.union(v.string(), v.null())),
    gitEmail: v.optional(v.union(v.string(), v.null())),
  },
  returns: legacyGitIdentity,
  handler: async (ctx, { sessionToken }) => {
    if (await accountOfSession(ctx.db, sessionToken) === null) throw new ConvexError(NOT_SIGNED_IN);
    throw new ConvexError("Update Jive. Git commit identity now comes from the repository's selected Git host connection.");
  },
});

/** The account's chosen preferences. Unset fields are left for the client to default. */
export const preferences = query({
  args: { sessionToken: v.string() },
  returns: accountPreferences,
  handler: async (ctx, { sessionToken }) => {
    const session = await resolveSession(ctx.db, sessionToken);
    const account = session === null ? null : await ctx.db.get(session.accountId);
    if (account === null) throw new ConvexError(NOT_SIGNED_IN);
    return account.preferences ?? {};
  },
});

/** Update the supplied fields together and keep the choices already stored for omitted fields. */
export const setPreferences = mutation({
  args: { sessionToken: v.string(), ...accountPreferenceFields },
  returns: accountPreferences,
  handler: async (ctx, { sessionToken, ...changes }) => {
    const session = await resolveAndExtendSession(ctx.db, sessionToken);
    const account = session === null ? null : await ctx.db.get(session.accountId);
    if (account === null) throw new ConvexError(NOT_SIGNED_IN);
    const preferences = { ...account.preferences, ...changes };
    await ctx.db.patch(account._id, { preferences });
    return preferences;
  },
});
