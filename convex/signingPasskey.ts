import { ConvexError, v } from "convex/values";
import { components, internal } from "./_generated/api";
import { action, internalQuery, type ActionCtx } from "./_generated/server";
import { NOT_SIGNED_IN } from "./model/sessions";

/**
 * Signing with the organization's npm passkey. OpenSK sends the ceremony's challenge with the person's session
 * token and the code repository, and gets back the signature. The passkey is held by the accountKeys component,
 * one per organization, beside that organization's npm connection. Every call resolves the session first, then acts
 * only on a passkey the caller's own account created (`authorizePasskeyCaller`).
 */

const repositoryArgs = {
  sessionToken: v.string(),
  repositoryOwner: v.string(),
  repositoryName: v.string(),
};

/** What a call refuses with when the organization's passkey belongs to another account. */
const ANOTHER_ACCOUNTS_PASSKEY = "This organization's signing passkey belongs to another account.";

/**
 * The account a passkey created before 0.18.1, which recorded no creator, belongs to. No record ties an
 * organization to an account yet (no membership), so it is the account that ran the npm work on production.
 */
const UNRECORDED_PASSKEY_ACCOUNT = "fir-brick-lens";

const fromBase64 = (value: string): ArrayBuffer =>
  Uint8Array.from(atob(value), (character) => character.charCodeAt(0)).buffer;

const toBase64 = (bytes: ArrayBuffer): string => {
  let binary = "";
  for (const byte of new Uint8Array(bytes)) binary += String.fromCharCode(byte);
  return btoa(binary);
};

/**
 * Throws unless the caller's account may use the organization's passkey: the account that created it, or for a
 * passkey created before 0.18.1, `UNRECORDED_PASSKEY_ACCOUNT`, recorded as its creator on that first allowed use. An
 * organization with no passkey yet passes: `ensure` creates it as the caller's.
 */
async function authorizePasskeyCaller(ctx: ActionCtx, caller: { readonly organizationId: string; readonly accountId: string }): Promise<void> {
  const creator = await ctx.runQuery(components.accountKeys.npmConnection.passkeyCreator, { organizationId: caller.organizationId });
  if (!creator.exists) return;
  if (creator.createdByAccountId !== null) {
    if (creator.createdByAccountId !== caller.accountId) throw new ConvexError(ANOTHER_ACCOUNTS_PASSKEY);
    return;
  }
  const unrecordedOwner = await ctx.runQuery(internal.signingPasskey.accountNamed, { username: UNRECORDED_PASSKEY_ACCOUNT });
  if (unrecordedOwner !== caller.accountId) throw new ConvexError(ANOTHER_ACCOUNTS_PASSKEY);
  await ctx.runMutation(components.accountKeys.npmConnection.recordPasskeyCreator, caller);
}

/** The organization's signing passkey, creating it on the first call as the caller's. Idempotent: one key per organization. */
export const ensure = action({
  args: repositoryArgs,
  returns: v.object({ credentialId: v.string(), publicKeySpki: v.string() }),
  handler: async (ctx, repository) => {
    const caller = await ctx.runQuery(internal.npmSessions.callerForRepository, repository);
    if (caller === null) throw new ConvexError(NOT_SIGNED_IN);
    await authorizePasskeyCaller(ctx, caller);
    const passkey = await ctx.runAction(components.accountKeys.npmConnection.ensurePasskey, caller);
    // Another account's call may have created it between the check and the creation.
    await authorizePasskeyCaller(ctx, caller);
    const current = await ctx.runQuery(internal.npmSessions.callerForRepository, repository);
    if (current === null || current.accountId !== caller.accountId || current.organizationId !== caller.organizationId) throw new ConvexError(NOT_SIGNED_IN);
    return passkey;
  },
});

/**
 * Signs `challenge` (base64) with the organization's passkey. Returns the raw ECDSA signature, base64. The server
 * does not interpret the challenge.
 */
export const sign = action({
  args: { ...repositoryArgs, challenge: v.string() },
  returns: v.object({ signature: v.string() }),
  handler: async (ctx, { challenge, ...repository }) => {
    const caller = await ctx.runQuery(internal.npmSessions.callerForRepository, repository);
    if (caller === null) throw new ConvexError(NOT_SIGNED_IN);
    await authorizePasskeyCaller(ctx, caller);
    const signed = await ctx.runAction(components.accountKeys.npmConnection.sign, {
      organizationId: caller.organizationId,
      challenge: fromBase64(challenge),
    });
    const current = await ctx.runQuery(internal.npmSessions.callerForRepository, repository);
    if (current === null || current.accountId !== caller.accountId || current.organizationId !== caller.organizationId) throw new ConvexError(NOT_SIGNED_IN);
    return { signature: toBase64(signed.signature) };
  },
});

/** The id of the account with this handle, or null. */
export const accountNamed = internalQuery({
  args: { username: v.string() },
  returns: v.union(v.null(), v.string()),
  handler: async (ctx, { username }) => {
    const account = await ctx.db.query("accounts").withIndex("by_username", (q) => q.eq("username", username)).first();
    return account !== null ? account._id : null;
  },
});
