import { ConvexError, v } from "convex/values";
import { Effect, pipe } from "effect";
import { internal } from "./_generated/api";
import { action, internalMutation, internalQuery, query, type MutationCtx, type QueryCtx } from "./_generated/server";
import { sealWithDeploymentKey, openWithDeploymentKey } from "../../model/sealing";
import { generateSigningPasskey, signWithPasskey } from "./signingPasskey";

/**
 * The organization's keychain: one passkey per website (`rpId`), owned by the organization. The private key stays
 * sealed here. A connector receives only `passkeyId`. The installing deployment signs at `POST /org-passkey/npm`.
 */

const NPM_RP_ID = "www.npmjs.com";
const NO_PASSKEY = "This organization has no signing passkey yet.";
const CONNECTOR = "npm" as const;

const passkeyFailure = (error: { readonly message: string }) => new Error(`the organization's signing passkey: ${error.message}`);
const arrayBuffer = (bytes: Uint8Array): ArrayBuffer => bytes.slice().buffer;

const publicPasskey = {
  passkeyId: v.string(),
  credentialId: v.string(),
  publicKeySpki: v.string(),
};

const byOrganizationAndRp = (ctx: QueryCtx | MutationCtx, organizationId: string, rpId: string) =>
  ctx.db.query("orgPasskeys").withIndex("by_organization_and_rp", (q) => q.eq("organizationId", organizationId).eq("rpId", rpId)).unique();

const published = (key: { passkeyId: string; credentialId: string; publicKeySpki: string }) => ({
  passkeyId: key.passkeyId,
  credentialId: key.credentialId,
  publicKeySpki: key.publicKeySpki,
});

/** Records the npm reference on the connection row when one exists. The token action also reads the keychain itself. */
async function noteNpmConnection(ctx: MutationCtx, organizationId: string, passkeyId: string, rpId: string): Promise<void> {
  if (rpId !== NPM_RP_ID) return;
  const connection = await ctx.db
    .query("npmConnections")
    .withIndex("by_organization_and_connector", (q) => q.eq("organizationId", organizationId).eq("connector", CONNECTOR))
    .unique();
  if (connection !== null && connection.passkeyId !== passkeyId) await ctx.db.patch(connection._id, { passkeyId });
}

/** The organization's passkey for `rpId`, or null when it has none. */
export const lookup = query({
  args: { organizationId: v.string(), rpId: v.string() },
  returns: v.union(v.null(), v.object(publicPasskey)),
  handler: async (ctx, { organizationId, rpId }) => {
    const key = await byOrganizationAndRp(ctx, organizationId, rpId);
    return key === null ? null : published(key);
  },
});

/**
 * The organization's passkey for `rpId`, creating it on the first call. Idempotent: one passkey per organization and
 * site, and an existing one is not rotated. For www.npmjs.com, a passkey stored on the older `signingPasskeys` table
 * is adopted without its account id.
 */
export const ensure = action({
  args: { organizationId: v.string(), rpId: v.string() },
  returns: v.object(publicPasskey),
  handler: async (ctx, { organizationId, rpId }) => {
    const existing = await ctx.runQuery(internal.orgKeychain.publicFor, { organizationId, rpId });
    if (existing !== null) return existing;
    if (rpId === NPM_RP_ID) {
      const adopted = await ctx.runMutation(internal.orgKeychain.adoptLegacy, { organizationId, passkeyId: crypto.randomUUID() });
      if (adopted !== null) return adopted;
    }
    const generated = await generateSigningPasskey();
    const { sealed, keyVersion } = await Effect.runPromise(pipe(sealWithDeploymentKey(generated.privateKeyPkcs8), Effect.mapError(passkeyFailure)));
    return await ctx.runMutation(internal.orgKeychain.store, {
      organizationId,
      rpId,
      passkeyId: crypto.randomUUID(),
      credentialId: generated.credentialId,
      publicKeySpki: generated.publicKeySpki,
      sealedPrivateKey: sealed,
      keyVersion,
    });
  },
});

/** Signs `challenge` with the organization's passkey. Refuses a passkey that is not that organization's. */
export const sign = action({
  args: { organizationId: v.string(), passkeyId: v.string(), challenge: v.bytes() },
  returns: v.object({ signature: v.bytes() }),
  handler: async (ctx, { organizationId, passkeyId, challenge }) => {
    const key = await ctx.runQuery(internal.orgKeychain.sealed, { organizationId, passkeyId });
    if (key === null) throw new ConvexError(NO_PASSKEY);
    const privateKeyPkcs8 = await Effect.runPromise(pipe(
      openWithDeploymentKey({ sealed: key.sealedPrivateKey, keyVersion: key.keyVersion }),
      Effect.mapError(passkeyFailure),
    ));
    const signature = await signWithPasskey(privateKeyPkcs8, new Uint8Array(challenge));
    return { signature: arrayBuffer(signature) };
  },
});

export const publicFor = internalQuery({
  args: { organizationId: v.string(), rpId: v.string() },
  returns: v.union(v.null(), v.object(publicPasskey)),
  handler: async (ctx, { organizationId, rpId }) => {
    const key = await byOrganizationAndRp(ctx, organizationId, rpId);
    return key === null ? null : published(key);
  },
});

/** The sealed key, only when `passkeyId` belongs to `organizationId`. */
export const sealed = internalQuery({
  args: { organizationId: v.string(), passkeyId: v.string() },
  returns: v.union(v.null(), v.object({ credentialId: v.string(), sealedPrivateKey: v.string(), keyVersion: v.number() })),
  handler: async (ctx, { organizationId, passkeyId }) => {
    const key = await ctx.db.query("orgPasskeys").withIndex("by_passkey", (q) => q.eq("passkeyId", passkeyId)).unique();
    if (key === null || key.organizationId !== organizationId) return null;
    return { credentialId: key.credentialId, sealedPrivateKey: key.sealedPrivateKey, keyVersion: key.keyVersion };
  },
});

/** Stores the passkey unless one was stored meanwhile, and returns the public key the organization ends up with. */
export const store = internalMutation({
  args: {
    organizationId: v.string(),
    rpId: v.string(),
    passkeyId: v.string(),
    credentialId: v.string(),
    publicKeySpki: v.string(),
    sealedPrivateKey: v.string(),
    keyVersion: v.number(),
  },
  returns: v.object(publicPasskey),
  handler: async (ctx, args) => {
    const existing = await byOrganizationAndRp(ctx, args.organizationId, args.rpId);
    if (existing !== null) return published(existing);
    await ctx.db.insert("orgPasskeys", { ...args, createdAt: Date.now() });
    await noteNpmConnection(ctx, args.organizationId, args.passkeyId, args.rpId);
    return published(args);
  },
});

/**
 * Copies the organization's older npm passkey into the keychain. The account that created the old row is not copied:
 * the key belongs to the organization.
 */
export const adoptLegacy = internalMutation({
  args: { organizationId: v.string(), passkeyId: v.string() },
  returns: v.union(v.null(), v.object(publicPasskey)),
  handler: async (ctx, { organizationId, passkeyId }) => {
    const existing = await byOrganizationAndRp(ctx, organizationId, NPM_RP_ID);
    if (existing !== null) return published(existing);
    const legacy = await ctx.db
      .query("signingPasskeys")
      .withIndex("by_organization_and_connector", (q) => q.eq("organizationId", organizationId).eq("connector", CONNECTOR))
      .unique();
    if (legacy === null) return null;
    await ctx.db.insert("orgPasskeys", {
      organizationId,
      rpId: NPM_RP_ID,
      passkeyId,
      credentialId: legacy.credentialId,
      publicKeySpki: legacy.publicKeySpki,
      sealedPrivateKey: legacy.sealedPrivateKey,
      keyVersion: legacy.keyVersion,
      createdAt: Date.now(),
    });
    await noteNpmConnection(ctx, organizationId, passkeyId, NPM_RP_ID);
    return { passkeyId, credentialId: legacy.credentialId, publicKeySpki: legacy.publicKeySpki };
  },
});
