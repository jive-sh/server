import { v } from "convex/values";
import { Effect, pipe } from "effect";
import { internal } from "./_generated/api";
import { action, internalMutation, internalQuery, mutation, query } from "./_generated/server";
import { openWithDeploymentKey, sealWithDeploymentKey } from "../../model/sealing";

/**
 * The admin key of an organization's self-hosted Convex server. A managed server has none stored: its keys are minted
 * per deploy. One per organization, sealed under `CONNECTION_KEY`. `credential` is what `provision` hands the
 * organization's deploy job; neither function checks a session, since the installing app resolves the organization
 * first and passes its id.
 */

const credentialFailure = (e: { readonly message: string }) => new Error(`the organization's Convex server key: ${e.message}`);

/** The key, or null when the organization has no Convex server. Unseals under `CONNECTION_KEY`. */
export const credential = action({
  args: { organizationId: v.string() },
  returns: v.union(v.null(), v.object({ credential: v.string() })),
  handler: async (ctx, { organizationId }) => {
    const stored = await ctx.runQuery(internal.convexServer.sealedCredential, { organizationId });
    if (stored === null) return null;
    const credential = await Effect.runPromise(pipe(
      openWithDeploymentKey({ sealed: stored.sealedCredential, keyVersion: stored.keyVersion }),
      Effect.mapError(credentialFailure),
    ));
    return { credential };
  },
});

/** Seals and stores the key, replacing one already stored. */
export const save = action({
  args: { organizationId: v.string(), credential: v.string() },
  returns: v.null(),
  handler: async (ctx, { organizationId, credential }) => {
    const sealed = await Effect.runPromise(pipe(sealWithDeploymentKey(credential), Effect.mapError(credentialFailure)));
    await ctx.runMutation(internal.convexServer.store, { organizationId, sealedCredential: sealed.sealed, keyVersion: sealed.keyVersion });
    return null;
  },
});

/** Whether the organization has a stored key. Never reads it. */
export const isStored = query({
  args: { organizationId: v.string() },
  returns: v.boolean(),
  handler: async (ctx, { organizationId }) =>
    await ctx.db.query("convexServerCredentials").withIndex("by_organization", (q) => q.eq("organizationId", organizationId)).unique() !== null,
});

/** Deletes the organization's stored key, answering whether there was one. */
export const remove = mutation({
  args: { organizationId: v.string() },
  returns: v.boolean(),
  handler: async (ctx, { organizationId }) => {
    const stored = await ctx.db.query("convexServerCredentials").withIndex("by_organization", (q) => q.eq("organizationId", organizationId)).unique();
    if (stored === null) return false;
    await ctx.db.delete(stored._id);
    return true;
  },
});

export const sealedCredential = internalQuery({
  args: { organizationId: v.string() },
  returns: v.union(v.null(), v.object({ sealedCredential: v.string(), keyVersion: v.number() })),
  handler: async (ctx, { organizationId }) => {
    const stored = await ctx.db.query("convexServerCredentials").withIndex("by_organization", (q) => q.eq("organizationId", organizationId)).unique();
    return stored === null ? null : { sealedCredential: stored.sealedCredential, keyVersion: stored.keyVersion };
  },
});

export const store = internalMutation({
  args: { organizationId: v.string(), sealedCredential: v.string(), keyVersion: v.number() },
  returns: v.null(),
  handler: async (ctx, args) => {
    const existing = await ctx.db.query("convexServerCredentials").withIndex("by_organization", (q) => q.eq("organizationId", args.organizationId)).unique();
    if (existing === null) await ctx.db.insert("convexServerCredentials", args);
    else await ctx.db.patch(existing._id, { sealedCredential: args.sealedCredential, keyVersion: args.keyVersion });
    return null;
  },
});
