import { v, type Infer } from "convex/values";
import { Effect, Option, Schema, Struct, pipe } from "effect";
import { api, internal } from "./_generated/api";
import { action, internalMutation, query, type DatabaseReader } from "./_generated/server";
import { sealWithDeploymentKey } from "../../model/sealing";
import { toBase64Url } from "../../model/tokens";

/**
 * Jive's one key for organization access tokens, which the installing app signs with after authorizing the caller
 * (`organizations:accessToken`). It is never a worker key and never touches `workerSigningKeys`.
 */

const publicKey = v.object({
  kty: v.literal("EC"),
  crv: v.literal("P-256"),
  x: v.string(),
  y: v.string(),
  alg: v.literal("ES256"),
  use: v.literal("sig"),
  kid: v.string(),
});
const signingKey = v.object({ keyId: v.string(), keyVersion: v.number(), sealed: v.string(), publicKey });
type SigningKey = Infer<typeof signingKey>;

/** The one key kept; none before the first token request made it. */
const keptKey = async (db: DatabaseReader): Promise<Option.Option<SigningKey>> =>
  Option.map(
    Option.fromNullOr(await db.query("accessTokenSigningKeys").withIndex("by_creation_time").first()),
    Struct.pick(["keyId", "keyVersion", "sealed", "publicKey"]),
  );

/** The key, or null before the first token request made it. */
export const active = query({
  args: {},
  returns: v.union(v.null(), signingKey),
  handler: async (ctx) => Option.match(await keptKey(ctx.db), { onNone: () => {}, onSome: (key) => key }),
});

/** A P-256 public key's coordinates, which its JWK always has. */
const coordinatesOf = Schema.decodeUnknownSync(Schema.Struct({ x: Schema.String, y: Schema.String }));

/** The key, creating it on the first call. First calls racing each other all end with the one key `store` kept. */
export const ensure = action({
  args: {},
  returns: signingKey,
  handler: async (ctx): Promise<SigningKey> => {
    const maybeExisting = Option.fromNullOr(await ctx.runQuery(api.accessTokenSigningKey.active, {}));
    if (Option.isSome(maybeExisting)) return maybeExisting.value;
    const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const { x, y } = coordinatesOf(await crypto.subtle.exportKey("jwk", pair.publicKey));
    const keyId = crypto.randomUUID();
    const privateKey = toBase64Url(new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey)));
    const { sealed, keyVersion } = await Effect.runPromise(
      pipe(
        sealWithDeploymentKey(JSON.stringify({ keyId, privateKey })),
        Effect.mapError((e) => new Error(`the access token key: ${e.message}`)),
      ),
    );
    return await ctx.runMutation(internal.accessTokenSigningKey.store, {
      keyId,
      keyVersion,
      sealed,
      publicKey: { kty: "EC", crv: "P-256", x, y, alg: "ES256", use: "sig", kid: keyId },
    });
  },
});

/** Keeps the key unless one was kept meanwhile, and returns the one kept. */
export const store = internalMutation({
  args: signingKey.fields,
  returns: signingKey,
  handler: async (ctx, key) => {
    const maybeKept = await keptKey(ctx.db);
    if (Option.isSome(maybeKept)) return maybeKept.value;
    await ctx.db.insert("accessTokenSigningKeys", { ...key, createdAt: Date.now() });
    return key;
  },
});
