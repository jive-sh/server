import { ConvexError, v } from "convex/values";
import { Effect, pipe } from "effect";
import { internal } from "./_generated/api";
import { action, internalMutation, internalQuery, mutation, query } from "./_generated/server";
import { openWithDeploymentKey, sealWithDeploymentKey } from "../../model/sealing";
import { generateSigningPasskey, signWithPasskey } from "./signingPasskey";

/**
 * The organization's npm connection (connector `npm`).
 *
 * `token` is what `provision` calls once it has the organization. It passes the token, and the keychain's passkey
 * reference when there is one, to the npm connector. It does not check a session: the installing app does that before
 * it calls, and passes the organization id. `sign` signs with the organization keychain's npm passkey and returns the
 * raw ECDSA signature, not a WebAuthn assertion and not an npm one-time password. `save`, `status`, `markRegistered`
 * and `ensurePasskey` are how the app's session-checked wrappers write the connection; they are not that contract.
 * `ensurePasskey` still records an account id on the older table. The organization keychain is `orgKeychain`.
 */

const NO_PASSKEY = "This organization has no signing passkey yet.";
const CONNECTOR = "npm" as const;
const NPM_RP_ID = "www.npmjs.com";

const tokenFailure = (e: { readonly message: string }) => new Error(`the organization's npm connection: ${e.message}`);
const passkeyFailure = (e: { readonly message: string }) => new Error(`the organization's signing passkey: ${e.message}`);

const arrayBuffer = (bytes: Uint8Array): ArrayBuffer => bytes.slice().buffer;

/**
 * The npm token, or null when this organization has no connection. Unseals under `CONNECTION_KEY`.
 */
export const token = action({
  args: { organizationId: v.string() },
  returns: v.union(v.null(), v.object({ token: v.string(), passkeyId: v.optional(v.string()) })),
  handler: async (ctx, { organizationId }) => {
    const stored = await ctx.runQuery(internal.npmConnection.sealedToken, { organizationId });
    if (stored === null) return null;
    const opened = await Effect.runPromise(pipe(
      openWithDeploymentKey({ sealed: stored.sealedToken, keyVersion: stored.keyVersion }),
      Effect.mapError(tokenFailure),
    ));
    const passkey = await ctx.runQuery(internal.orgKeychain.publicFor, { organizationId, rpId: NPM_RP_ID });
    return passkey === null ? { token: opened } : { token: opened, passkeyId: passkey.passkeyId };
  },
});

/**
 * Signs `challenge` with the organization's npm passkey. `signature` is raw ECDSA P-256 SHA-256 `r‖s`.
 * Throws when the organization has no passkey yet. A passkey that exists only on the older table is adopted first.
 */
export const sign = action({
  args: { organizationId: v.string(), challenge: v.bytes() },
  returns: v.object({ credentialId: v.string(), signature: v.bytes() }),
  handler: async (ctx, { organizationId, challenge }) => {
    const existing = await ctx.runQuery(internal.orgKeychain.publicFor, { organizationId, rpId: NPM_RP_ID });
    const key = existing ?? await ctx.runMutation(internal.orgKeychain.adoptLegacy, { organizationId, passkeyId: crypto.randomUUID() });
    if (key === null) throw new ConvexError(NO_PASSKEY);
    const sealed = await ctx.runQuery(internal.orgKeychain.sealed, { organizationId, passkeyId: key.passkeyId });
    if (sealed === null) throw new ConvexError(NO_PASSKEY);
    const privateKeyPkcs8 = await Effect.runPromise(pipe(
      openWithDeploymentKey({ sealed: sealed.sealedPrivateKey, keyVersion: sealed.keyVersion }),
      Effect.mapError(passkeyFailure),
    ));
    const signature = await signWithPasskey(privateKeyPkcs8, new Uint8Array(challenge));
    return { credentialId: sealed.credentialId, signature: arrayBuffer(signature) };
  },
});

/** Seals and stores the npm token for the organization, replacing one already stored. */
export const save = action({
  args: { organizationId: v.string(), token: v.string() },
  returns: v.null(),
  handler: async (ctx, { organizationId, token }) => {
    const sealed = await Effect.runPromise(pipe(sealWithDeploymentKey(token), Effect.mapError(tokenFailure)));
    await ctx.runMutation(internal.npmConnection.store, {
      organizationId,
      sealedToken: sealed.sealed,
      keyVersion: sealed.keyVersion,
    });
    return null;
  },
});

/** Whether the organization has an npm token, and whether npm has accepted the signing passkey. */
export const status = query({
  args: { organizationId: v.string() },
  returns: v.object({ hasToken: v.boolean(), passkeyRegistered: v.boolean() }),
  handler: async (ctx, { organizationId }) => {
    const stored = await ctx.db
      .query("npmConnections")
      .withIndex("by_organization_and_connector", (q) => q.eq("organizationId", organizationId).eq("connector", CONNECTOR))
      .unique();
    return { hasToken: stored !== null, passkeyRegistered: stored?.passkeyRegistered ?? false };
  },
});

/** Records that npm accepted the signing passkey, so a later publish does not need the person. */
export const markRegistered = mutation({
  args: { organizationId: v.string() },
  returns: v.null(),
  handler: async (ctx, { organizationId }) => {
    const existing = await ctx.db
      .query("npmConnections")
      .withIndex("by_organization_and_connector", (q) => q.eq("organizationId", organizationId).eq("connector", CONNECTOR))
      .unique();
    if (existing !== null) await ctx.db.patch(existing._id, { passkeyRegistered: true });
    return null;
  },
});

/**
 * The organization's signing passkey, creating it on the first call with `accountId` as the account that created it.
 * Idempotent: one passkey per organization. The app checks the caller may use it (`passkeyCreator`) before and after.
 */
export const ensurePasskey = action({
  args: { organizationId: v.string(), accountId: v.string() },
  returns: v.object({ credentialId: v.string(), publicKeySpki: v.string() }),
  handler: async (ctx, { organizationId, accountId }) => {
    const existing = await ctx.runQuery(internal.npmConnection.passkeyPublic, { organizationId });
    if (existing !== null) return existing;
    const generated = await generateSigningPasskey();
    const { sealed, keyVersion } = await Effect.runPromise(pipe(
      sealWithDeploymentKey(generated.privateKeyPkcs8),
      Effect.mapError(passkeyFailure),
    ));
    return await ctx.runMutation(internal.npmConnection.storePasskey, {
      organizationId,
      credentialId: generated.credentialId,
      publicKeySpki: generated.publicKeySpki,
      sealedPrivateKey: sealed,
      keyVersion,
      createdByAccountId: accountId,
    });
  },
});

/** Whether the organization has a signing passkey, and the account that created it when that is recorded. */
export const passkeyCreator = query({
  args: { organizationId: v.string() },
  returns: v.object({ exists: v.boolean(), createdByAccountId: v.union(v.null(), v.string()) }),
  handler: async (ctx, { organizationId }) => {
    const key = await ctx.db
      .query("signingPasskeys")
      .withIndex("by_organization_and_connector", (q) => q.eq("organizationId", organizationId).eq("connector", CONNECTOR))
      .unique();
    if (key === null) return { exists: false, createdByAccountId: null };
    return { exists: true, createdByAccountId: key.createdByAccountId !== undefined ? key.createdByAccountId : null };
  },
});

/**
 * Records `accountId` as the creator of every passkey that has none (each created before 0.18.1), and answers how many.
 * A recorded creator is never replaced.
 */
export const recordCreatorOfUnrecordedPasskeys = mutation({
  args: { accountId: v.string() },
  returns: v.number(),
  handler: async (ctx, { accountId }) => {
    const unrecorded = (await ctx.db.query("signingPasskeys").collect()).filter((key) => key.createdByAccountId === undefined);
    for (const key of unrecorded) await ctx.db.patch(key._id, { createdByAccountId: accountId });
    return unrecorded.length;
  },
});

export const sealedToken = internalQuery({
  args: { organizationId: v.string() },
  returns: v.union(v.null(), v.object({ sealedToken: v.string(), keyVersion: v.number() })),
  handler: async (ctx, { organizationId }) => {
    const stored = await ctx.db
      .query("npmConnections")
      .withIndex("by_organization_and_connector", (q) => q.eq("organizationId", organizationId).eq("connector", CONNECTOR))
      .unique();
    return stored === null ? null : { sealedToken: stored.sealedToken, keyVersion: stored.keyVersion };
  },
});

export const store = internalMutation({
  args: { organizationId: v.string(), sealedToken: v.string(), keyVersion: v.number() },
  returns: v.null(),
  handler: async (ctx, args) => {
    const existing = await ctx.db
      .query("npmConnections")
      .withIndex("by_organization_and_connector", (q) => q.eq("organizationId", args.organizationId).eq("connector", CONNECTOR))
      .unique();
    if (existing === null) {
      await ctx.db.insert("npmConnections", {
        organizationId: args.organizationId,
        connector: CONNECTOR,
        sealedToken: args.sealedToken,
        keyVersion: args.keyVersion,
        passkeyRegistered: false,
        createdAt: Date.now(),
      });
    } else {
      await ctx.db.patch(existing._id, { sealedToken: args.sealedToken, keyVersion: args.keyVersion });
    }
    return null;
  },
});

export const passkeyPublic = internalQuery({
  args: { organizationId: v.string() },
  returns: v.union(v.null(), v.object({ credentialId: v.string(), publicKeySpki: v.string() })),
  handler: async (ctx, { organizationId }) => {
    const key = await ctx.db
      .query("signingPasskeys")
      .withIndex("by_organization_and_connector", (q) => q.eq("organizationId", organizationId).eq("connector", CONNECTOR))
      .unique();
    return key === null ? null : { credentialId: key.credentialId, publicKeySpki: key.publicKeySpki };
  },
});

export const sealedPasskey = internalQuery({
  args: { organizationId: v.string() },
  returns: v.union(v.null(), v.object({
    credentialId: v.string(),
    sealedPrivateKey: v.string(),
    keyVersion: v.number(),
  })),
  handler: async (ctx, { organizationId }) => {
    const key = await ctx.db
      .query("signingPasskeys")
      .withIndex("by_organization_and_connector", (q) => q.eq("organizationId", organizationId).eq("connector", CONNECTOR))
      .unique();
    return key === null ? null : { credentialId: key.credentialId, sealedPrivateKey: key.sealedPrivateKey, keyVersion: key.keyVersion };
  },
});

/** Stores the passkey unless one was stored meanwhile, and returns the public key the organization ends up with. */
export const storePasskey = internalMutation({
  args: {
    organizationId: v.string(),
    credentialId: v.string(),
    publicKeySpki: v.string(),
    sealedPrivateKey: v.string(),
    keyVersion: v.number(),
    createdByAccountId: v.string(),
  },
  returns: v.object({ credentialId: v.string(), publicKeySpki: v.string() }),
  handler: async (ctx, args) => {
    const existing = await ctx.db
      .query("signingPasskeys")
      .withIndex("by_organization_and_connector", (q) => q.eq("organizationId", args.organizationId).eq("connector", CONNECTOR))
      .unique();
    if (existing !== null) return { credentialId: existing.credentialId, publicKeySpki: existing.publicKeySpki };
    await ctx.db.insert("signingPasskeys", { ...args, connector: CONNECTOR, createdAt: Date.now() });
    return { credentialId: args.credentialId, publicKeySpki: args.publicKeySpki };
  },
});
