import { ConvexError, v } from "convex/values";
import { mutation, query } from "./_generated/server";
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
