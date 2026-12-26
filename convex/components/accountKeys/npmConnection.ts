import { v } from "convex/values";
import { Effect, Option, Struct, pipe } from "effect";
import { internal } from "./_generated/api";
import { action, internalMutation, internalQuery, mutation, query, type DatabaseReader } from "./_generated/server";
import { openWithDeploymentKey, sealWithDeploymentKey } from "../../model/sealing";

/**
 * The organization's legacy npm connection (connector `npm`).
 *
 * `token` unseals the organization's stored npm token under `CONNECTION_KEY`. It does not check a session: the
 * installing app does that before it calls, and passes the organization id. `save`, `status`, and `markRegistered`
 * are the component wrappers used by the app's deployment/session-checked endpoints. Organization signing passkeys
 * now live on each organization's own Convex server.
 */

const CONNECTOR = "npm" as const;

const tokenFailure = (e: { readonly message: string }) => new Error(`the organization's npm connection: ${e.message}`);

const connectionRow = async (db: DatabaseReader, organizationId: string) =>
  Option.fromNullOr(
    await db
      .query("npmConnections")
      .withIndex("by_organization_and_connector", (q) => q.eq("organizationId", organizationId).eq("connector", CONNECTOR))
      .unique(),
  );

/**
 * The npm token, or null when this organization has no connection. Unseals under `CONNECTION_KEY`.
 */
export const token = action({
  args: { organizationId: v.string() },
  returns: v.union(v.null(), v.object({ token: v.string() })),
  handler: async (ctx, { organizationId }) => {
    const maybeStored = Option.fromNullOr(await ctx.runQuery(internal.npmConnection.sealedToken, { organizationId }));
    if (Option.isNone(maybeStored)) return;
    const { sealedToken, keyVersion } = maybeStored.value;
    return { token: await Effect.runPromise(pipe(openWithDeploymentKey({ sealed: sealedToken, keyVersion }), Effect.mapError(tokenFailure))) };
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
  },
});

/** Whether the organization has an npm token, and whether npm has accepted the signing passkey. */
export const status = query({
  args: { organizationId: v.string() },
  returns: v.object({ hasToken: v.boolean(), passkeyRegistered: v.boolean() }),
  handler: async (ctx, { organizationId }) => {
    const maybeStored = await connectionRow(ctx.db, organizationId);
    return { hasToken: Option.isSome(maybeStored), passkeyRegistered: Option.exists(maybeStored, ({ passkeyRegistered }) => passkeyRegistered) };
  },
});

/** Records that npm accepted the signing passkey, so a later publish does not need the person. */
export const markRegistered = mutation({
  args: { organizationId: v.string() },
  returns: v.null(),
  handler: async (ctx, { organizationId }) => {
    const maybeStored = await connectionRow(ctx.db, organizationId);
    if (Option.isSome(maybeStored)) await ctx.db.patch(maybeStored.value._id, { passkeyRegistered: true });
  },
});

export const sealedToken = internalQuery({
  args: { organizationId: v.string() },
  returns: v.union(v.null(), v.object({ sealedToken: v.string(), keyVersion: v.number() })),
  handler: async (ctx, { organizationId }) =>
    Option.match(await connectionRow(ctx.db, organizationId), { onNone: () => {}, onSome: Struct.pick(["sealedToken", "keyVersion"]) }),
});

export const store = internalMutation({
  args: { organizationId: v.string(), sealedToken: v.string(), keyVersion: v.number() },
  returns: v.null(),
  handler: async (ctx, args) => {
    const maybeStored = await connectionRow(ctx.db, args.organizationId);
    if (Option.isNone(maybeStored)) await ctx.db.insert("npmConnections", { ...args, connector: CONNECTOR, passkeyRegistered: false, createdAt: Date.now() });
    else await ctx.db.patch(maybeStored.value._id, { sealedToken: args.sealedToken, keyVersion: args.keyVersion });
  },
});
