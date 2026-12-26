import { Array as Arr, Data, Effect, Option, Schema, pipe } from "effect";
import type { BillingStatus } from "./billing";
import { fromBase64Url } from "./tokens";

/**
 * How Jive's billing organization tells this server an account's billing status changed (`POST /billing-status`).
 *
 * The billing organization's own Convex server holds the payment provider's credential and receives its webhooks. When a
 * webhook changes an account's billing status, that server signs a short token saying so with its own signing key, the
 * one `jive-abstract-organization` keeps in `WORKER_SIGNING_KEY` and publishes at `ORGANIZATION_JWKS_PATH` on its site,
 * and posts it here. This server checks it against that published key, so no credential of the billing organization's is
 * stored here, and nobody else can set a status: only a token signed by that server's key, for this audience, passes.
 *
 * - Issuer: the billing organization's server's site address, `https://<deployment>.convex.site`.
 * - Audience: `BILLING_STATUS_AUDIENCE`, apart from every audience that key signs for its compute workers.
 * - Header `typ`: `BILLING_STATUS_TOKEN_TYPE`.
 * - Claims: `sub` the account id this server gave the billing organization in its billing access token
 *   (`model/billingAccessToken.ts`), `status`, `changedAt` (milliseconds: when the provider recorded the change), and
 *   `iat` and `exp`, at most `LONGEST_LIFETIME_SECONDS` apart.
 */

/** The organization whose server holds Jive's payment provider credential and reports billing statuses. */
export const BILLING_ORGANIZATION = "jive-sh";
export const BILLING_STATUS_AUDIENCE = "jive-billing-status";
export const BILLING_STATUS_TOKEN_TYPE = "jive-billing-status+jwt";
/** `jive-abstract-organization`'s `ORGANIZATION_WORKER_JWKS_PATH`: where an organization's server publishes its signing key. */
export const ORGANIZATION_JWKS_PATH = "/.well-known/organization-worker-jwks.json";
const LONGEST_LIFETIME_SECONDS = 300;

/** The `.convex.site` address of a Convex cloud deployment's `.convex.cloud` address, where its HTTP actions are. */
export const siteUrlOf = (cloudUrl: string): Option.Option<string> => {
  if (!URL.canParse(cloudUrl)) return Option.none();
  const url = new URL(cloudUrl);
  if (url.protocol !== "https:" || !url.hostname.endsWith(".convex.cloud")) return Option.none();
  return Option.some(`https://${url.hostname.replace(/\.convex\.cloud$/, ".convex.site")}`);
};

export interface BillingStatusReport {
  readonly account: string;
  readonly status: BillingStatus;
  readonly changedAt: number;
}

/** The token isn't one the billing organization's server signed for this server, live now. Deliberately no more specific. */
export class BillingStatusTokenRefused extends Data.TaggedError("BillingStatusTokenRefused") {}

const Header = Schema.Struct({ alg: Schema.Literal("ES256"), typ: Schema.Literal(BILLING_STATUS_TOKEN_TYPE), kid: Schema.String });
const Claims = Schema.Struct({
  iss: Schema.String,
  aud: Schema.Literal(BILLING_STATUS_AUDIENCE),
  sub: Schema.String,
  iat: Schema.Number,
  exp: Schema.Number,
  status: Schema.Literals(["cardOnFile", "paymentFailed", "none"]),
  changedAt: Schema.Number,
});
const PublicKey = Schema.Struct({ kty: Schema.Literal("EC"), crv: Schema.Literal("P-256"), x: Schema.String, y: Schema.String, kid: Schema.String });
const Jwks = Schema.Struct({ keys: Schema.Array(Schema.Unknown) });
const TokenParts = Schema.Tuple([Schema.String, Schema.String, Schema.String]);

const decodeOrRefuse = <A>(schema: Schema.Codec<A, unknown>, value: unknown): Effect.Effect<A, BillingStatusTokenRefused> =>
  Effect.mapError(Schema.decodeUnknownEffect(schema)(value), () => new BillingStatusTokenRefused());

/** One dot-separated part of the token: JSON, base64url. */
const decodePart = <A>(schema: Schema.Codec<A, unknown>, part: string): Effect.Effect<A, BillingStatusTokenRefused> =>
  Effect.flatMap(Effect.try({ try: () => new TextDecoder().decode(fromBase64Url(part)), catch: () => new BillingStatusTokenRefused() }), (json) =>
    decodeOrRefuse(Schema.fromJsonString(schema), json),
  );

export interface PlausibleBillingStatusToken {
  readonly keyId: string;
  /** What the signature is of. */
  readonly signed: string;
  readonly signature: string;
  readonly report: BillingStatusReport;
}

/**
 * A token shaped as a billing status token from `issuer`, live at `now`, before any key is fetched to check its
 * signature, so a post that couldn't pass costs no fetch. It proves nothing until `verifyBillingStatusToken` has checked it.
 */
export const readBillingStatusToken = (input: {
  readonly token: string;
  readonly issuer: string;
  readonly now: number;
}): Effect.Effect<PlausibleBillingStatusToken, BillingStatusTokenRefused> =>
  Effect.gen(function* () {
    const [headerPart, claimsPart, signature] = yield* decodeOrRefuse(TokenParts, input.token.split("."));
    const { kid } = yield* decodePart(Header, headerPart);
    const { iss, sub, iat, exp, status, changedAt } = yield* decodePart(Claims, claimsPart);
    const nowSeconds = Math.floor(input.now / 1000);
    if (iss !== input.issuer || exp <= nowSeconds || iat > nowSeconds + 60 || exp - iat > LONGEST_LIFETIME_SECONDS)
      return yield* new BillingStatusTokenRefused();
    return { keyId: kid, signed: `${headerPart}.${claimsPart}`, signature, report: { account: sub, status, changedAt } };
  });

/** The key set the billing organization's server publishes on its site. Without it no token can be checked, so none passes. */
export const publishedKeysOf = (siteUrl: string): Effect.Effect<unknown, BillingStatusTokenRefused> =>
  Effect.tryPromise({
    try: async (): Promise<unknown> => {
      const response = await fetch(siteUrl + ORGANIZATION_JWKS_PATH);
      if (!response.ok) throw new Error(`the billing organization's keys answered HTTP ${response.status}`);
      return await response.json();
    },
    catch: () => new BillingStatusTokenRefused(),
  });

/** The report a billing status token makes, once its signature checks against a key in `jwks`, the billing organization's published key set. */
export const verifyBillingStatusToken = (input: {
  readonly token: PlausibleBillingStatusToken;
  readonly jwks: unknown;
}): Effect.Effect<BillingStatusReport, BillingStatusTokenRefused> =>
  Effect.gen(function* () {
    const { keyId, signed, signature, report } = input.token;
    const { keys } = yield* decodeOrRefuse(Jwks, input.jwks);
    // The set can hold keys of other kinds, which never signed this token.
    const { kty, crv, x, y } = yield* pipe(
      Arr.findFirst(keys, (candidate) => Option.filter(Schema.decodeUnknownOption(PublicKey)(candidate), ({ kid }) => kid === keyId)),
      Option.match({ onNone: () => Effect.fail(new BillingStatusTokenRefused()), onSome: Effect.succeed }),
    );
    const isValid = yield* Effect.tryPromise({
      try: async () => {
        const publicKey = await crypto.subtle.importKey("jwk", { kty, crv, x, y }, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
        return await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, publicKey, fromBase64Url(signature), new TextEncoder().encode(signed));
      },
      catch: () => new BillingStatusTokenRefused(),
    });
    if (!isValid) return yield* new BillingStatusTokenRefused();
    return report;
  });
