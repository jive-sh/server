import { v, type Infer } from "convex/values";
import { Effect, pipe } from "effect";
import { api, internal } from "./_generated/api";
import { action, internalMutation, query } from "./_generated/server";
import { sealWithDeploymentKey } from "../../model/sealing";
import { toBase64Url } from "../../model/tokens";

/**
 * Jive's one key for organization access tokens, which the installing app signs with after authorizing the caller
 * (`organizations:accessToken`). It is never a worker key and never touches `workerSigningKeys`.
 */

const publicKey = v.object({ kty: v.literal("EC"), crv: v.literal("P-256"), x: v.string(), y: v.string(), alg: v.literal("ES256"), use: v.literal("sig"), kid: v.string() });
const signingKey = v.object({ keyId: v.string(), keyVersion: v.number(), sealed: v.string(), publicKey });

/** The key, or null before the first token request made it. */
export const active = query({
  args: {},
  returns: v.union(v.null(), signingKey),
  handler: async (ctx) => {
    const key = await ctx.db.query("accessTokenSigningKeys").first();
    if (key === null) return null;
    const { keyId, keyVersion, sealed, publicKey } = key;
    return { keyId, keyVersion, sealed, publicKey };
  },
});

/** The key, creating it on the first call. First calls racing each other all end with the one key `store` kept. */
export const ensure = action({
  args: {},
  returns: signingKey,
  handler: async (ctx): Promise<Infer<typeof signingKey>> => {
    const existing = await ctx.runQuery(api.accessTokenSigningKey.active, {});
    if (existing !== null) return existing;
    const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const { x, y } = await crypto.subtle.exportKey("jwk", pair.publicKey);
    if (x === undefined || y === undefined) throw new Error("the new access token key has no public coordinates");
    const keyId = crypto.randomUUID();
    const privateKey = toBase64Url(new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey)));
    const { sealed, keyVersion } = await Effect.runPromise(pipe(
      sealWithDeploymentKey(JSON.stringify({ keyId, privateKey })),
      Effect.mapError((e) => new Error(`the access token key: ${e.message}`)),
    ));
    return await ctx.runMutation(internal.accessTokenSigningKey.store, {
      keyId, keyVersion, sealed, publicKey: { kty: "EC", crv: "P-256", x, y, alg: "ES256", use: "sig", kid: keyId },
    });
  },
});

/** Keeps the key unless one was kept meanwhile, and returns the one kept. */
export const store = internalMutation({
  args: signingKey.fields,
  returns: signingKey,
  handler: async (ctx, key) => {
    const existing = await ctx.db.query("accessTokenSigningKeys").first();
    if (existing !== null) {
      const { keyId, keyVersion, sealed, publicKey } = existing;
      return { keyId, keyVersion, sealed, publicKey };
    }
    await ctx.db.insert("accessTokenSigningKeys", { ...key, createdAt: Date.now() });
    return key;
  },
});
