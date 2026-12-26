import { v } from "convex/values";
import { Effect, pipe } from "effect";
import { internal } from "./_generated/api";
import { action, internalMutation, internalQuery, mutation, query } from "./_generated/server";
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

/**
 * The npm token, or null when this organization has no connection. Unseals under `CONNECTION_KEY`.
 */
export const token = action({
  args: { organizationId: v.string() },
  returns: v.union(v.null(), v.object({ token: v.string() })),
  handler: async (ctx, { organizationId }) => {
    const stored = await ctx.runQuery(internal.npmConnection.sealedToken, { organizationId });
    if (stored === null) return null;
    const opened = await Effect.runPromise(pipe(
      openWithDeploymentKey({ sealed: stored.sealedToken, keyVersion: stored.keyVersion }),
      Effect.mapError(tokenFailure),
    ));
    return { token: opened };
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
