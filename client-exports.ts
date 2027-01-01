/** Choices shared by the account preference validators and every client. */
export const APPEARANCE_CHOICES = ["system", "light", "dark"] as const;
export const LOOK_NAMES = ["ink", "slate", "paper", "terminal", "bloom", "bold"] as const;
export const TAB_STYLES = ["flat", "boxed"] as const;

/**
 * Single source of truth for organization Convex usage-limit tiers on `@jive-sh/server`, shipped standalone in
 * `@jive-sh/server-client` so `@jive-sh/app` never duplicates tier numbers.
 *
 * Limits are monthly per-deployment guardrails aligned with Convex Professional's team allowance (50 GB DB I/O,
 * 25M function calls, 50 GB data egress, 250 GB-hours compute). Warning thresholds fire at 80% and disable thresholds
 * enforce at 100%, keeping every threshold a clean positive integer as Convex's Deployment Usage Limits API requires.
 */

export const BILLING_TIER_IDS = ["free", "pro", "scale"] as const;
export type BillingTierId = (typeof BILLING_TIER_IDS)[number];

export const DEFAULT_BILLING_TIER: BillingTierId = "free";

/** Organizations preconfigured above the default tier when no explicit tier is stored yet. */
export const PRECONFIGURED_ORGANIZATION_TIERS: Readonly<Record<string, BillingTierId>> = {
  "jive-sh": "pro",
};

export const USAGE_LIMIT_WINDOW = "month" as const;
export type UsageLimitWindow = typeof USAGE_LIMIT_WINDOW;

export const WARNING_THRESHOLD_RATIO = 0.8;

export const USAGE_LIMIT_KEYS = ["database-io", "function-calls", "data-egress", "query-mutation-compute"] as const;
export type UsageLimitKey = (typeof USAGE_LIMIT_KEYS)[number];

export interface UsageLimitMetricMeta {
  readonly key: UsageLimitKey;
  /** Matches `CONVEX_PRICES` labels in `convex/model/convexPrices.ts`. */
  readonly label: string;
  readonly unit: string;
}

export const USAGE_LIMIT_METRICS: ReadonlyArray<UsageLimitMetricMeta> = [
  { key: "database-io", label: "Database I/O", unit: "GB" },
  { key: "function-calls", label: "Function calls", unit: "calls" },
  { key: "data-egress", label: "Data egress", unit: "GB" },
  { key: "query-mutation-compute", label: "Query and mutation compute", unit: "GB-hours" },
];

export interface BillingTierLimit {
  readonly key: UsageLimitKey;
  readonly label: string;
  readonly unit: string;
  readonly window: UsageLimitWindow;
  readonly warning: number;
  readonly disable: number;
}

export interface BillingTierDefinition {
  readonly id: BillingTierId;
  readonly name: string;
  readonly description: string;
  readonly limits: ReadonlyArray<BillingTierLimit>;
}

function warningFor(disable: number): number {
  const warning = Math.round(disable * WARNING_THRESHOLD_RATIO);
  if (!Number.isInteger(disable) || disable < 1 || !Number.isInteger(warning) || warning < 1 || warning >= disable) {
    throw new Error(`Invalid tier disable limit: ${disable}`);
  }
  return warning;
}

function makeTier(input: {
  readonly id: BillingTierId;
  readonly name: string;
  readonly description: string;
  readonly disableLimits: Readonly<Record<UsageLimitKey, number>>;
}): BillingTierDefinition {
  return {
    id: input.id,
    name: input.name,
    description: input.description,
    limits: USAGE_LIMIT_METRICS.map(({ key, label, unit }) => {
      const disable = input.disableLimits[key];
      return { key, label, unit, window: USAGE_LIMIT_WINDOW, warning: warningFor(disable), disable };
    }),
  };
}

const TIER_BY_ID: Readonly<Record<BillingTierId, BillingTierDefinition>> = {
  free: makeTier({
    id: "free",
    name: "Free",
    description: "Starter monthly per-deployment limits for new managed organizations.",
    disableLimits: {
      "database-io": 5,
      "function-calls": 2_000_000,
      "data-egress": 5,
      "query-mutation-compute": 25,
    },
  }),
  pro: makeTier({
    id: "pro",
    name: "Pro",
    description: "Standard monthly limits sized so active organizations stay within team allowance.",
    disableLimits: {
      "database-io": 15,
      "function-calls": 8_000_000,
      "data-egress": 15,
      "query-mutation-compute": 80,
    },
  }),
  scale: makeTier({
    id: "scale",
    name: "Scale",
    description: "High-throughput monthly limits matching the full Convex Pro monthly allowance.",
    disableLimits: {
      "database-io": 50,
      "function-calls": 25_000_000,
      "data-egress": 50,
      "query-mutation-compute": 250,
    },
  }),
};

export const BILLING_TIERS: ReadonlyArray<BillingTierDefinition> = BILLING_TIER_IDS.map((id) => TIER_BY_ID[id]);

export const billingTierById = (id: BillingTierId): BillingTierDefinition => TIER_BY_ID[id];

export const isBillingTierId = (value: string): value is BillingTierId => BILLING_TIER_IDS.some((id) => id === value);

/**
 * Domain-separated per-organization session credential derivation, shipped standalone in `@jive-sh/server-client`
 * so `@jive-sh/app`, `jive`, and `skill-sync` derive the exact same `jive_org_...` bearer token locally from a raw
 * Jive session token without making a round-trip to `@jive-sh/server`.
 *
 * Derivation (two-stage HMAC-SHA256):
 * 1. `orgMaster = base64url(HMAC-SHA256(key = UTF8(sessionToken), data = UTF8("jive-org-master-v1")))`
 * 2. `orgToken  = "jive_org_" + base64url(HMAC-SHA256(key = orgMasterBytes, data = UTF8("jive-org-session-v1:" + organization)))`
 */
export const ORG_MASTER_LABEL = "jive-org-master-v1";
export const ORG_SESSION_LABEL_PREFIX = "jive-org-session-v1:";
export const ORG_SESSION_TOKEN_PREFIX = "jive_org_";

const orgSessionEncoder = new TextEncoder();

function encodeBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

function decodeBase64Url(value: string): Uint8Array<ArrayBuffer> {
  const binary = atob(value.replaceAll("-", "+").replaceAll("_", "/"));
  return Uint8Array.from({ length: binary.length }, (_, index) => binary.charCodeAt(index));
}

async function hmacSha256Bytes(keyBytes: Uint8Array<ArrayBuffer>, message: string): Promise<Uint8Array<ArrayBuffer>> {
  const key = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, orgSessionEncoder.encode(message)));
}

/** Derives the intermediate organization master secret (base64url, 32 bytes) from a raw Jive session token. */
export async function deriveOrgMaster(sessionToken: string): Promise<string> {
  return encodeBase64Url(await hmacSha256Bytes(orgSessionEncoder.encode(sessionToken), ORG_MASTER_LABEL));
}

/** Derives the per-organization bearer credential (`jive_org_...`) from a session's organization master secret. */
export async function deriveOrgSessionTokenFromMaster(orgMaster: string, organization: string): Promise<string> {
  const derived = await hmacSha256Bytes(decodeBase64Url(orgMaster), ORG_SESSION_LABEL_PREFIX + organization);
  return ORG_SESSION_TOKEN_PREFIX + encodeBase64Url(derived);
}

/** Derives the per-organization bearer credential (`jive_org_...`) directly from a Jive session token. */
export async function deriveOrgSessionToken(sessionToken: string, organization: string): Promise<string> {
  const orgMaster = await deriveOrgMaster(sessionToken);
  return await deriveOrgSessionTokenFromMaster(orgMaster, organization);
}

/**
 * Signed ES256 proof token constants for cross-origin `*.jive.sh` service sign-in (`signInRequests:openForService` /
 * `signInRequests:claimForService`). Services verify tokens against `@jive-sh/server`'s `GET /.well-known/jwks.json`
 * and check `alg: "ES256"`, `typ`, `iss`, and their own registered origin as `aud`.
 */
export const SERVICE_SIGN_IN_TOKEN_ISSUER = "https://api.jive.sh";
export const SERVICE_SIGN_IN_TOKEN_TYPE = "jive-service-sign-in+jwt";
export const SERVICE_SIGN_IN_TOKEN_SECONDS = 600;
export const SERVICE_SIGN_IN_JWKS_PATH = "/.well-known/jwks.json";
