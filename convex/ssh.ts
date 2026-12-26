import { v } from "convex/values";
import { Option, Schema } from "effect";
import { components, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { action, internalAction, internalMutation, internalQuery, query, type ActionCtx, type QueryCtx } from "./_generated/server";
import { accountOf, extendedSession, liveSession, notSignedIn } from "./model/sessions";

/**
 * Signing with the account's SSH key on the server (Alex, 2026-11-01: "There's just an ssh sign request. You don't
 * create keys. You can fetch the public key or sign"). The public API is `publicKey` and `sign`. Every account has its
 * key from sign-up (`ensureAccountKey`, called by `auth:register`), and the deploy gives one to any account without
 * (`afterDeploy`). The key is held by the accountKeys component; these functions check the session, then call it.
 * Every call resolves the session first, so a revoked or expired session signs nothing, and each signature is a use
 * of the session that extends it (`extendedSession`).
 */

/** The account's public key line. Every account gets its key at sign-up or from the deploy, so none should be missing; this says so if one is. */
export const publicKeyOf = async (ctx: Pick<QueryCtx, "runQuery">, accountId: Id<"accounts">): Promise<{ publicKey: string }> =>
  Option.getOrThrowWith(
    Option.fromNullOr(await ctx.runQuery(components.accountKeys.ssh.publicKey, { accountId })),
    () => new Error(`account ${accountId} has no SSH key; the next deploy creates it`),
  );

/** The account's OpenSSH public key (`ssh-ed25519 … jive.sh`). */
export const publicKey = query({
  args: { sessionToken: v.string() },
  returns: v.object({ publicKey: v.string() }),
  handler: async (ctx, { sessionToken }) => {
    const session = Option.getOrThrowWith(await liveSession(ctx.db, sessionToken), notSignedIn);
    return await publicKeyOf(ctx, session.accountId);
  },
});

/**
 * Signs `data` with the account's SSH key and returns the signature in SSH's encoding (`string "ssh-ed25519" ||
 * string <64-byte signature>`), what an agent puts in `SSH_AGENT_SIGN_RESPONSE`. The server does not read `data`.
 */
export const sign = action({
  args: { sessionToken: v.string(), data: v.bytes() },
  returns: v.object({ signature: v.bytes() }),
  handler: async (ctx, { sessionToken, data }) => {
    const { accountId } = Option.getOrThrowWith(Option.fromNullOr(await ctx.runMutation(internal.ssh.caller, { sessionToken })), notSignedIn);
    return await ctx.runAction(components.accountKeys.ssh.sign, { accountId, data });
  },
});

/** Who the session belongs to, extending it; null when the session is not live. */
export const caller = internalMutation({
  args: { sessionToken: v.string() },
  returns: v.union(v.null(), v.object({ accountId: v.id("accounts"), username: v.string() })),
  handler: async (ctx, { sessionToken }) =>
    Option.match(await accountOf(ctx.db, await extendedSession(ctx.db, sessionToken)), {
      onNone: () => {},
      onSome: ({ _id, username }) => ({ accountId: _id, username }),
    }),
});

/**
 * Makes sure the account has its SSH key, creating it when it has none: the component's `createKey` is idempotent.
 * Called by `auth:register` before it returns, so a new account has its key from its first session.
 */
export async function ensureAccountKey(ctx: ActionCtx, account: { readonly accountId: Id<"accounts"> }): Promise<void> {
  await ctx.runAction(components.accountKeys.ssh.createKey, { accountId: account.accountId });
}

/** `ensureAccountKey` for a mutation that creates an account (`seed:accountWithPasskey`), which schedules it. */
export const ensureKey = internalAction({
  args: { accountId: v.id("accounts") },
  returns: v.null(),
  handler: async (ctx, account) => {
    await ensureAccountKey(ctx, account);
  },
});

/** Every account, for the deploy's backfill. */
export const accounts = internalQuery({
  args: {},
  returns: v.array(v.object({ accountId: v.id("accounts"), username: v.string() })),
  handler: async (ctx) => (await ctx.db.query("accounts").collect()).map((account) => ({ accountId: account._id, username: account.username })),
});

/**
 * Run by the deploy after the push (`backend-convex.afterDeploy`), with the commit and the environment the hook passes:
 * gives every account that has no SSH key one. Running it again creates nothing.
 */
export const afterDeploy = internalAction({
  args: { sourceCommitSha: v.string(), environment: v.string() },
  returns: v.object({ accounts: v.number(), created: v.number() }),
  handler: async (ctx) => {
    const accounts = await ctx.runQuery(internal.ssh.accounts, {});
    let created = 0;
    for (const { accountId } of accounts) {
      if (Option.isSome(Option.fromNullOr(await ctx.runQuery(components.accountKeys.ssh.publicKey, { accountId })))) continue;
      await ensureAccountKey(ctx, { accountId });
      created += 1;
    }
    return { accounts: accounts.length, created };
  },
});

const encodeSealedKey = Schema.encodeSync(
  Schema.Struct({ sealed: Schema.OptionFromNullOr(Schema.Struct({ sealedPrivateKey: Schema.String, keyVersion: Schema.Number })) }),
);

/** The session's sealed key; null when the session is not live, `sealed: null` when the account has no key. */
export const sealedKey = internalQuery({
  args: { sessionToken: v.string() },
  returns: v.union(v.null(), v.object({ sealed: v.union(v.null(), v.object({ sealedPrivateKey: v.string(), keyVersion: v.number() })) })),
  handler: async (ctx, { sessionToken }) => {
    const maybeSession = await liveSession(ctx.db, sessionToken);
    if (Option.isNone(maybeSession)) return;
    return encodeSealedKey({ sealed: Option.fromNullOr(await ctx.runQuery(components.accountKeys.ssh.sealed, { accountId: maybeSession.value.accountId })) });
  },
});
