import { Option, Schema } from "effect";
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

const decodeJsonPart = <A>(decode: (input: unknown) => Option.Option<A>, part: string): Option.Option<A> => {
  try {
    return decode(JSON.parse(new TextDecoder().decode(fromBase64Url(part))));
  } catch {
    return Option.none();
  }
};

/**
 * Whether a token is shaped as a billing status token from `issuer`, live at `now`, before any key is fetched to check
 * its signature, so a post that couldn't pass costs no fetch.
 */
export function isPlausibleBillingStatusToken(input: { readonly token: string; readonly issuer: string; readonly now: number }): boolean {
  const parts = input.token.split(".");
  if (parts.length !== 3) return false;
  const header = decodeJsonPart(Schema.decodeUnknownOption(Header), parts[0]!);
  const claims = decodeJsonPart(Schema.decodeUnknownOption(Claims), parts[1]!);
  if (Option.isNone(header) || Option.isNone(claims)) return false;
  const { iss, iat, exp } = claims.value;
  const nowSeconds = Math.floor(input.now / 1000);
  return iss === input.issuer && exp > nowSeconds && iat <= nowSeconds + 60 && exp - iat <= LONGEST_LIFETIME_SECONDS;
}

/**
 * The report a billing status token makes, once its signature checks against a key in `jwks` (the billing
 * organization's published key set), its issuer is `issuer` and it is live at `now`; none otherwise.
 */
export async function verifyBillingStatusToken(input: {
  readonly token: string;
  readonly issuer: string;
  readonly jwks: unknown;
  readonly now: number;
}): Promise<Option.Option<BillingStatusReport>> {
  const parts = input.token.split(".");
  if (parts.length !== 3) return Option.none();
  const [headerPart, claimsPart, signaturePart] = parts as [string, string, string];
  const header = decodeJsonPart(Schema.decodeUnknownOption(Header), headerPart);
  const claims = decodeJsonPart(Schema.decodeUnknownOption(Claims), claimsPart);
  const jwks = Schema.decodeUnknownOption(Jwks)(input.jwks);
  if (Option.isNone(header) || Option.isNone(claims) || Option.isNone(jwks)) return Option.none();
  const key = jwks.value.keys.map((candidate) => Schema.decodeUnknownOption(PublicKey)(candidate))
    .flatMap((decoded) => Option.isSome(decoded) && decoded.value.kid === header.value.kid ? [decoded.value] : [])[0];
  if (key === undefined) return Option.none();
  const { iss, sub, iat, exp, status, changedAt } = claims.value;
  const nowSeconds = Math.floor(input.now / 1000);
  if (iss !== input.issuer || exp <= nowSeconds || iat > nowSeconds + 60 || exp - iat > LONGEST_LIFETIME_SECONDS) return Option.none();
  try {
    const publicKey = await crypto.subtle.importKey("jwk", { kty: key.kty, crv: key.crv, x: key.x, y: key.y }, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    const valid = await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, publicKey, fromBase64Url(signaturePart), new TextEncoder().encode(`${headerPart}.${claimsPart}`));
    return valid ? Option.some({ account: sub, status, changedAt }) : Option.none();
  } catch {
    return Option.none();
  }
}
