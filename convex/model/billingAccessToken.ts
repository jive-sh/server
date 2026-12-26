import { Effect } from "effect";
import { JIVE_TOKEN_ISSUER } from "./es256Jwt";
import { signWithAccessTokenKey, type AccessTokenSigningKey } from "./organizationAccessToken";
import type { ConnectionKey } from "./sealing";

/**
 * The token the app sends Jive's billing organization's server (`billing:accessToken`) to save or change the signed-in
 * account's payment method: it names only the account, for any signed-in account, member of that organization or not.
 * It is signed with Jive's one access token key, like an organization access token, but for its own audience
 * (`billingAccessAudience`) and `typ`, so neither passes as the other. The billing organization's server trusts it
 * through `customJwt` with issuer `JIVE_TOKEN_ISSUER`, this server's `GET /.well-known/jwks.json`, `ES256` and that
 * audience. The account id in `sub` is what that server reports statuses back for (`model/billingStatusToken.ts`).
 */
export const BILLING_ACCESS_TOKEN_TYPE = "jive-billing-access+jwt";
export const BILLING_ACCESS_TOKEN_SECONDS = 600;
export const billingAccessAudience = (organization: string) => "jive-billing:" + organization;

export const signBillingAccessToken = (input: {
  readonly signingKey: AccessTokenSigningKey;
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
    const token = yield* signWithAccessTokenKey({ signingKey: input.signingKey, sealingKey: input.sealingKey, typ: BILLING_ACCESS_TOKEN_TYPE, claims });
    return { token, expiresAt: exp * 1000 };
  });
