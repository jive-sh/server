import { Effect, Schema } from "effect";
import { signEs256Jwt } from "./es256Jwt";
import { open, type ConnectionKey } from "./sealing";

/** The access token key as `accountKeys.accessTokenSigningKey` keeps it (used for `billing:accessToken`). */
export interface AccessTokenSigningKey {
  readonly keyId: string;
  readonly keyVersion: number;
  readonly sealed: string;
}

const SealedKey = Schema.fromJsonString(Schema.Struct({ keyId: Schema.String, privateKey: Schema.String }));

/**
 * Signs `claims` with Jive's access token key, opened under `sealingKey` (used by `model/billingAccessToken.ts`).
 */
export const signWithAccessTokenKey = (input: {
  readonly signingKey: AccessTokenSigningKey;
  readonly sealingKey: ConnectionKey;
  readonly typ: string;
  readonly claims: Readonly<Record<string, unknown>>;
}) =>
  Effect.gen(function* () {
    const { signingKey, sealingKey } = input;
    if (signingKey.keyVersion !== sealingKey.version) return yield* Effect.fail(new Error("The access token key is sealed under another CONNECTION_KEY"));
    const payload = yield* open(sealingKey, signingKey.sealed);
    return yield* Effect.tryPromise({
      try: async () => {
        const stored = Schema.decodeUnknownSync(SealedKey)(payload);
        if (stored.keyId !== signingKey.keyId) throw new Error("The access token key does not match its record");
        return await signEs256Jwt({ privateKey: stored.privateKey, keyId: signingKey.keyId, typ: input.typ, claims: input.claims });
      },
      catch: () => new Error("Access token could not be signed"),
    });
  });
