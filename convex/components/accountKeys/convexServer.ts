import { v } from "convex/values";
import { Effect, Option, Struct, pipe } from "effect";
import { internal } from "./_generated/api";
import { action, mutation, internalMutation, internalQuery, type DatabaseReader } from "./_generated/server";
import { openWithDeploymentKey, sealWithDeploymentKey } from "../../model/sealing";

/**
 * The admin key of an organization's self-hosted Convex server. A managed server has none stored: its keys are minted
 * per deploy. One per organization, sealed under `CONNECTION_KEY`. `credential` is what `provision` hands the
 * organization's deploy job; neither function checks a session, since the installing app resolves the organization
 * first and passes its id.
 */

const credentialFailure = (e: { readonly message: string }) => new Error(`the organization's Convex server key: ${e.message}`);

const credentialRow = async (db: DatabaseReader, organizationId: string) =>
  Option.fromNullOr(
    await db
      .query("convexServerCredentials")
      .withIndex("by_organization", (q) => q.eq("organizationId", organizationId))
      .unique(),
  );

/** The key, or null when the organization has no Convex server. Unseals under `CONNECTION_KEY`. */
export const credential = action({
  args: { organizationId: v.string() },
  returns: v.union(v.null(), v.object({ credential: v.string() })),
  handler: async (ctx, { organizationId }) => {
    const maybeStored = Option.fromNullOr(await ctx.runQuery(internal.convexServer.sealedCredential, { organizationId }));
    if (Option.isNone(maybeStored)) return;
    const { sealedCredential, keyVersion } = maybeStored.value;
    return { credential: await Effect.runPromise(pipe(openWithDeploymentKey({ sealed: sealedCredential, keyVersion }), Effect.mapError(credentialFailure))) };
  },
});

/** Seals and stores the key, replacing one already stored. */
export const save = action({
  args: { organizationId: v.string(), credential: v.string() },
  returns: v.null(),
  handler: async (ctx, { organizationId, credential }) => {
    const sealed = await Effect.runPromise(pipe(sealWithDeploymentKey(credential), Effect.mapError(credentialFailure)));
    await ctx.runMutation(internal.convexServer.store, { organizationId, sealedCredential: sealed.sealed, keyVersion: sealed.keyVersion });
  },
});

export const sealedCredential = internalQuery({
  args: { organizationId: v.string() },
  returns: v.union(v.null(), v.object({ sealedCredential: v.string(), keyVersion: v.number() })),
  handler: async (ctx, { organizationId }) =>
    Option.match(await credentialRow(ctx.db, organizationId), { onNone: () => {}, onSome: Struct.pick(["sealedCredential", "keyVersion"]) }),
});

export const store = internalMutation({
  args: { organizationId: v.string(), sealedCredential: v.string(), keyVersion: v.number() },
  returns: v.null(),
  handler: async (ctx, args) => {
    const maybeStored = await credentialRow(ctx.db, args.organizationId);
    if (Option.isNone(maybeStored)) await ctx.db.insert("convexServerCredentials", args);
    else await ctx.db.patch(maybeStored.value._id, { sealedCredential: args.sealedCredential, keyVersion: args.keyVersion });
  },
});

/** Deletes the organization's stored admin key, when it has one (`organizations:remove`). */
export const remove = mutation({
  args: { organizationId: v.string() },
  returns: v.null(),
  handler: async (ctx, { organizationId }) => {
    const maybeStored = await credentialRow(ctx.db, organizationId);
    if (Option.isSome(maybeStored)) await ctx.db.delete(maybeStored.value._id);
  },
});
