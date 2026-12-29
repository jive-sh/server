import { Effect, Schema } from "effect";
import { JIVE_TOKEN_ISSUER, signEs256Jwt } from "./es256Jwt";
import { open, type ConnectionKey } from "./sealing";

/**
 * The token the app sends Jive's billing organization's server (`billing:accessToken`) to save or change the signed-in
 * account's payment method: it names only the account, for any signed-in account, member of that organization or not.
 * The billing server verifies the ES256 signature using this server's `GET /.well-known/jwks.json` and checks
 * `JIVE_TOKEN_ISSUER` and `billingAccessAudience`. It reports statuses for the account in `sub` (`model/billingStatusToken.ts`).
 */
export const BILLING_ACCESS_TOKEN_TYPE = "jive-billing-access+jwt";
export const BILLING_ACCESS_TOKEN_SECONDS = 600;
export const billingAccessAudience = (organization: string) => "jive-billing:" + organization;

const SealedKey = Schema.fromJsonString(Schema.Struct({ keyId: Schema.String, privateKey: Schema.String }));

export const signBillingAccessToken = (input: {
  readonly signingKey: { readonly keyId: string; readonly keyVersion: number; readonly sealed: string };
  readonly sealingKey: ConnectionKey;
  readonly organization: string;
  readonly account: string;
  readonly now: number;
  readonly sessionExpiresAt: number;
}) =>
  Effect.gen(function* () {
    const iat = Math.floor(input.now / 1000);
    const exp = Math.min(iat + BILLING_ACCESS_TOKEN_SECONDS, Math.floor(input.sessionExpiresAt / 1000));
    if (exp <= iat) return yield* Effect.fail(new Error("Session expired"));
    const claims = { iss: JIVE_TOKEN_ISSUER, aud: billingAccessAudience(input.organization), sub: input.account, iat, exp };
    const { signingKey, sealingKey } = input;
    if (signingKey.keyVersion !== sealingKey.version) return yield* Effect.fail(new Error("The access token key is sealed under another CONNECTION_KEY"));
    const payload = yield* open(sealingKey, signingKey.sealed);
    const token = yield* Effect.tryPromise({
      try: async () => {
        const stored = Schema.decodeUnknownSync(SealedKey)(payload);
        if (stored.keyId !== signingKey.keyId) throw new Error("The access token key does not match its record");
        return await signEs256Jwt({ privateKey: stored.privateKey, keyId: signingKey.keyId, typ: BILLING_ACCESS_TOKEN_TYPE, claims });
      },
      catch: () => new Error("Access token could not be signed"),
    });
    return { token, expiresAt: exp * 1000 };
  });
