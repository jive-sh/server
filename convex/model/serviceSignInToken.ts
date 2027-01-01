import { Array as Arr, Data, Effect, Option, Schema, pipe } from "effect";
import {
  SERVICE_SIGN_IN_JWKS_PATH,
  SERVICE_SIGN_IN_TOKEN_ISSUER,
  SERVICE_SIGN_IN_TOKEN_SECONDS,
  SERVICE_SIGN_IN_TOKEN_TYPE,
} from "../../client-exports";
import { JIVE_TOKEN_ISSUER, signEs256Jwt } from "./es256Jwt";
import { open, type ConnectionKey } from "./sealing";
import { fromBase64Url } from "./tokens";

export { SERVICE_SIGN_IN_JWKS_PATH, SERVICE_SIGN_IN_TOKEN_ISSUER, SERVICE_SIGN_IN_TOKEN_SECONDS, SERVICE_SIGN_IN_TOKEN_TYPE };

/**
 * Short-lived ES256 JWT proof issued when a registered `*.jive.sh` service claims an approved sign-in request
 * (`signInRequests:claimForService`).
 *
 * - Header: `{ alg: "ES256", typ: "jive-service-sign-in+jwt", kid }` (distinct `typ` from `jive-billing-access+jwt`).
 * - Claims: `{ iss: "https://api.jive.sh", aud: <registered service origin>, sub: <immutable account id>, iat, exp, jti }`.
 * - Verification: receiver fetches `GET /.well-known/jwks.json`, verifies the ES256 signature with the JWK named by
 *   `kid`, and checks `typ`, `iss`, its own origin as `aud`, and token lifetime (`<= 600s`, unexpired).
 * - The service receives NO user session token and cannot call person-level `@jive-sh/server` functions.
 */

const CLOCK_SKEW_SECONDS = 60;

const SealedKey = Schema.fromJsonString(Schema.Struct({ keyId: Schema.String, privateKey: Schema.String }));

/** The token is not a valid live service sign-in proof for the expected audience. Deliberately no more specific. */
export class ServiceSignInTokenRefused extends Data.TaggedError("ServiceSignInTokenRefused") {}

export interface VerifiedServiceSignInToken {
  readonly accountId: string;
  readonly audience: string;
  readonly issuer: string;
  readonly issuedAt: number;
  readonly expiresAt: number;
  readonly jwtId: string;
}

const Header = Schema.Struct({
  alg: Schema.Literal("ES256"),
  typ: Schema.Literal(SERVICE_SIGN_IN_TOKEN_TYPE),
  kid: Schema.String,
});

const Claims = Schema.Struct({
  iss: Schema.Literal(JIVE_TOKEN_ISSUER),
  aud: Schema.String,
  sub: Schema.String,
  iat: Schema.Number,
  exp: Schema.Number,
  jti: Schema.String,
});

const PublicKey = Schema.Struct({
  kty: Schema.Literal("EC"),
  crv: Schema.Literal("P-256"),
  x: Schema.String,
  y: Schema.String,
  kid: Schema.String,
  alg: Schema.OptionFromOptionalKey(Schema.Literal("ES256")),
  use: Schema.OptionFromOptionalKey(Schema.Literal("sig")),
});

const Jwks = Schema.Struct({ keys: Schema.Array(Schema.Unknown) });
const TokenParts = Schema.Tuple([Schema.String, Schema.String, Schema.String]);

const decodeOrRefuse = <A>(schema: Schema.Codec<A, unknown>, value: unknown): Effect.Effect<A, ServiceSignInTokenRefused> =>
  Effect.mapError(Schema.decodeUnknownEffect(schema)(value), () => new ServiceSignInTokenRefused());

const decodePart = <A>(schema: Schema.Codec<A, unknown>, part: string): Effect.Effect<A, ServiceSignInTokenRefused> =>
  Effect.flatMap(Effect.try({ try: () => new TextDecoder().decode(fromBase64Url(part)), catch: () => new ServiceSignInTokenRefused() }), (json) =>
    decodeOrRefuse(Schema.fromJsonString(schema), json),
  );

/** Signs a 10-minute ES256 service sign-in proof JWT bound to `audience` and immutable account id `account`. */
export const signServiceSignInToken = (input: {
  readonly signingKey: { readonly keyId: string; readonly keyVersion: number; readonly sealed: string };
  readonly sealingKey: ConnectionKey;
  readonly audience: string;
  readonly account: string;
  readonly now: number;
  readonly jwtId?: string;
}) =>
  Effect.gen(function* () {
    const iat = Math.floor(input.now / 1000);
    const exp = iat + SERVICE_SIGN_IN_TOKEN_SECONDS;
    const jti = Option.getOrElse(Option.fromUndefinedOr(input.jwtId), () => crypto.randomUUID());
    const claims = { iss: JIVE_TOKEN_ISSUER, aud: input.audience, sub: input.account, iat, exp, jti };
    const { signingKey, sealingKey } = input;
    if (signingKey.keyVersion !== sealingKey.version) {
      return yield* Effect.fail(new Error("The signing key is sealed under another CONNECTION_KEY"));
    }
    const payload = yield* open(sealingKey, signingKey.sealed);
    const token = yield* Effect.tryPromise({
      try: async () => {
        const stored = Schema.decodeUnknownSync(SealedKey)(payload);
        if (stored.keyId !== signingKey.keyId) throw new Error("The signing key does not match its record");
        return await signEs256Jwt({ privateKey: stored.privateKey, keyId: signingKey.keyId, typ: SERVICE_SIGN_IN_TOKEN_TYPE, claims });
      },
      catch: () => new Error("Service sign-in token could not be signed"),
    });
    return { token, expiresAt: exp * 1000 };
  });

/**
 * Verifies a service sign-in ES256 JWT against `jwks` (`GET /.well-known/jwks.json`) for `expectedAudience`.
 * Refuses wrong audience, wrong `typ`, wrong `iss`, expired/future/overlong tokens, unknown `kid`, or invalid signatures.
 */
export const verifyServiceSignInToken = (input: {
  readonly token: string;
  readonly expectedAudience: string;
  readonly jwks: unknown;
  readonly now?: number;
}): Effect.Effect<VerifiedServiceSignInToken, ServiceSignInTokenRefused> =>
  Effect.gen(function* () {
    const [headerPart, claimsPart, signature] = yield* decodeOrRefuse(TokenParts, input.token.split("."));
    const { kid } = yield* decodePart(Header, headerPart);
    const { iss, aud, sub, iat, exp, jti } = yield* decodePart(Claims, claimsPart);
    const nowMs = Option.getOrElse(Option.fromUndefinedOr(input.now), () => Date.now());
    const nowSeconds = Math.floor(nowMs / 1000);
    if (
      kid.length === 0 ||
      sub.length === 0 ||
      jti.length === 0 ||
      aud !== input.expectedAudience ||
      !Number.isFinite(iat) ||
      !Number.isFinite(exp) ||
      exp <= nowSeconds ||
      iat > nowSeconds + CLOCK_SKEW_SECONDS ||
      exp <= iat ||
      exp - iat > SERVICE_SIGN_IN_TOKEN_SECONDS
    ) {
      return yield* new ServiceSignInTokenRefused();
    }
    const { keys } = yield* decodeOrRefuse(Jwks, input.jwks);
    const { kty, crv, x, y } = yield* pipe(
      Arr.findFirst(keys, (candidate) => Option.filter(Schema.decodeUnknownOption(PublicKey)(candidate), (key) => key.kid === kid)),
      Option.match({ onNone: () => Effect.fail(new ServiceSignInTokenRefused()), onSome: Effect.succeed }),
    );
    const signed = `${headerPart}.${claimsPart}`;
    const isValid = yield* Effect.tryPromise({
      try: async () => {
        const publicKey = await crypto.subtle.importKey("jwk", { kty, crv, x, y }, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
        return await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, publicKey, fromBase64Url(signature), new TextEncoder().encode(signed));
      },
      catch: () => new ServiceSignInTokenRefused(),
    });
    if (!isValid) return yield* new ServiceSignInTokenRefused();
    return { accountId: sub, audience: aud, issuer: iss, issuedAt: iat * 1000, expiresAt: exp * 1000, jwtId: jti };
  });
