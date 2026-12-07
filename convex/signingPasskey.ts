import { ConvexError, v } from "convex/values";
import { components, internal } from "./_generated/api";
import { action } from "./_generated/server";
import { NOT_SIGNED_IN } from "./model/sessions";

/**
 * Signing with the organization's npm passkey. The software security key sends the ceremony's challenge with the
 * person's session token and the code repository, and gets back the signature. The passkey is held by the accountKeys
 * component's organization keychain, one per organization and website. The repository selects the organization. The
 * passkey is not owned by the account that was present when it was created.
 */

const repositoryArgs = {
  sessionToken: v.string(),
  repositoryOwner: v.string(),
  repositoryName: v.string(),
};

/** npm's site, the relying party the organization keychain registers a passkey for. */
const NPM_RP_ID = "www.npmjs.com";
const NO_PASSKEY = "This organization has no signing passkey yet.";

const fromBase64 = (value: string): ArrayBuffer =>
  Uint8Array.from(atob(value), (character) => character.charCodeAt(0)).buffer;

const toBase64 = (bytes: ArrayBuffer): string => {
  let binary = "";
  for (const byte of new Uint8Array(bytes)) binary += String.fromCharCode(byte);
  return btoa(binary);
};

/** The organization's signing passkey for npm, creating it on the first call. Idempotent: one key per organization. */
export const ensure = action({
  args: repositoryArgs,
  returns: v.object({ credentialId: v.string(), publicKeySpki: v.string() }),
  handler: async (ctx, repository) => {
    const caller = await ctx.runQuery(internal.npmSessions.callerForRepository, repository);
    if (caller === null) throw new ConvexError(NOT_SIGNED_IN);
    const passkey = await ctx.runAction(components.accountKeys.orgKeychain.ensure, {
      organizationId: caller.organizationId,
      rpId: NPM_RP_ID,
    });
    const current = await ctx.runQuery(internal.npmSessions.callerForRepository, repository);
    if (current === null || current.accountId !== caller.accountId || current.organizationId !== caller.organizationId) throw new ConvexError(NOT_SIGNED_IN);
    return { credentialId: passkey.credentialId, publicKeySpki: passkey.publicKeySpki };
  },
});

/**
 * Signs `challenge` (base64) with the organization's passkey. Returns the raw ECDSA signature, base64. The server
 * does not interpret the challenge. An organization with no passkey yet is refused; `ensure` is what creates one.
 */
export const sign = action({
  args: { ...repositoryArgs, challenge: v.string() },
  returns: v.object({ signature: v.string() }),
  handler: async (ctx, { challenge, ...repository }) => {
    const caller = await ctx.runQuery(internal.npmSessions.callerForRepository, repository);
    if (caller === null) throw new ConvexError(NOT_SIGNED_IN);
    const passkey = await ctx.runQuery(components.accountKeys.orgKeychain.lookup, {
      organizationId: caller.organizationId,
      rpId: NPM_RP_ID,
    });
    if (passkey === null) throw new ConvexError(NO_PASSKEY);
    const signed = await ctx.runAction(components.accountKeys.orgKeychain.sign, {
      organizationId: caller.organizationId,
      passkeyId: passkey.passkeyId,
      challenge: fromBase64(challenge),
    });
    const current = await ctx.runQuery(internal.npmSessions.callerForRepository, repository);
    if (current === null || current.accountId !== caller.accountId || current.organizationId !== caller.organizationId) throw new ConvexError(NOT_SIGNED_IN);
    return { signature: toBase64(signed.signature) };
  },
});
