import { ConvexError, v } from "convex/values";
import type { Doc } from "./_generated/dataModel";
import { mutation, query } from "./_generated/server";
import { accountPreferenceFields, accountPreferences } from "./model/accountPreferences";
import { NOT_SIGNED_IN } from "./model/sessions";
import { setUsername as storeUsername, usernameOf } from "./model/usernames";
import { resolveAndExtendSession, resolveSession } from "./model/beforeOption";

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

const gitIdentityValue = v.object({
  gitUsername: v.union(v.string(), v.null()),
  gitEmail: v.union(v.string(), v.null()),
});

function identityOf({ gitUsername, gitEmail }: Pick<Doc<"accounts">, "gitUsername" | "gitEmail">) {
  return { gitUsername: gitUsername ?? null, gitEmail: gitEmail ?? null };
}

/** The Git commit identity of the account this session opens. A read leaves the session expiry alone. */
export const gitIdentity = query({
  args: { sessionToken: v.string() },
  returns: gitIdentityValue,
  handler: async (ctx, { sessionToken }) => {
    const session = await resolveSession(ctx.db, sessionToken);
    const account = session === null ? null : await ctx.db.get(session.accountId);
    if (account === null) throw new ConvexError(NOT_SIGNED_IN);
    return identityOf(account);
  },
});

const UNSAFE_GIT_IDENTITY = /[<>\p{Cc}\u2028\u2029]/u;
const EMAIL_ADDRESS = /^[a-z0-9!#$%&'*+/=?^_{|}~-]+(?:\.[a-z0-9!#$%&'*+/=?^_{|}~-]+)*@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;

function normalizeGitField(typed: string | null, label: string, maxLength: number): string | undefined {
  if (typed === null) return undefined;
  if (UNSAFE_GIT_IDENTITY.test(typed)) {
    throw new ConvexError(label + " cannot contain angle brackets, control characters or line breaks.");
  }
  const value = typed.trim();
  if (value.length > maxLength) throw new ConvexError(label + " must be at most " + maxLength + " characters.");
  return value === "" ? undefined : value;
}

/** Updates the account's private Git commit identity. Omit a field to leave it alone. */
export const setGitIdentity = mutation({
  args: {
    sessionToken: v.string(),
    gitUsername: v.optional(v.union(v.string(), v.null())),
    gitEmail: v.optional(v.union(v.string(), v.null())),
  },
  returns: gitIdentityValue,
  handler: async (ctx, { sessionToken, gitUsername, gitEmail }) => {
    const session = await resolveAndExtendSession(ctx.db, sessionToken);
    const account = session === null ? null : await ctx.db.get(session.accountId);
    if (account === null) throw new ConvexError(NOT_SIGNED_IN);
    const name = gitUsername === undefined ? account.gitUsername : normalizeGitField(gitUsername, "Git username", 128);
    const email = gitEmail === undefined ? account.gitEmail : normalizeGitField(gitEmail, "Git email", 254);
    if (email !== undefined && (!EMAIL_ADDRESS.test(email) || email.indexOf("@") > 64)) {
      throw new ConvexError("Enter a valid Git email address.");
    }
    await ctx.db.patch(account._id, { gitUsername: name, gitEmail: email });
    return identityOf({ gitUsername: name, gitEmail: email });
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
