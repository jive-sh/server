import { Option } from "effect";
import type { ConvexServer } from "./convexServers";
import { fromBase64Url, sha256Hex, toBase64Url } from "./tokens";

/**
 * Domain-separated per-organization session credentials and signed session-sync pushes.
 *
 * Derivation (two-stage HMAC-SHA256):
 * 1. `orgMaster = HMAC-SHA256(key = UTF8(sessionToken), data = UTF8("jive-org-master-v1"))`
 * 2. `orgToken  = "jive_org_" + base64url(HMAC-SHA256(key = orgMaster, data = UTF8("jive-org-session-v1:" + organization)))`
 * 3. `orgTokenHash = sha256Hex(orgToken)`
 *
 * `@jive-sh/server` seals `orgMaster` at sign-in and never stores the raw `sessionToken`. Even with `orgMaster`, the
 * core `sessionToken` cannot be recovered. Each organization receives only `orgTokenHash` (never `sessionToken`,
 * `orgMaster`, or another organization's token), preventing replay against `@jive-sh/server` or any other organization.
 */

export const ORG_MASTER_LABEL = "jive-org-master-v1";
export const ORG_SESSION_LABEL_PREFIX = "jive-org-session-v1:";
export const ORG_SESSION_TOKEN_PREFIX = "jive_org_";

export const SESSION_SYNC_PATH = "/jive/session-sync";
export const SESSION_SYNC_SECRET_PREFIX = "jive_sync_";
export const SESSION_SYNC_TIMESTAMP_HEADER = "x-jive-sync-timestamp";
export const SESSION_SYNC_SIGNATURE_HEADER = "x-jive-sync-signature";
export const SESSION_SYNC_SIGNATURE_WINDOW_MS = 5 * 60 * 1000;

const encoder = new TextEncoder();

async function hmacSha256(keyBytes: Uint8Array<ArrayBuffer>, message: string): Promise<Uint8Array<ArrayBuffer>> {
  const key = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(message)));
}

function toHex(bytes: Uint8Array): string {
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let index = 0; index < a.length; index += 1) {
    diff |= a.charCodeAt(index) ^ b.charCodeAt(index);
  }
  return diff === 0;
}

/** Derives the intermediate organization master secret (base64url, 32 bytes) from a raw Jive session token. */
export async function deriveOrgMaster(sessionToken: string): Promise<string> {
  return toBase64Url(await hmacSha256(encoder.encode(sessionToken), ORG_MASTER_LABEL));
}

/** Derives the per-organization bearer credential (`jive_org_...`) from a session's organization master secret. */
export async function deriveOrgSessionTokenFromMaster(orgMaster: string, organization: string): Promise<string> {
  const derived = await hmacSha256(fromBase64Url(orgMaster), ORG_SESSION_LABEL_PREFIX + organization);
  return ORG_SESSION_TOKEN_PREFIX + toBase64Url(derived);
}

/** Derives the per-organization bearer credential (`jive_org_...`) directly from a Jive session token. */
export async function deriveOrgSessionToken(sessionToken: string, organization: string): Promise<string> {
  const orgMaster = await deriveOrgMaster(sessionToken);
  return await deriveOrgSessionTokenFromMaster(orgMaster, organization);
}

/** Computes `SHA-256(orgToken)` hex from a session's organization master secret. */
export async function orgSessionTokenHashFromMaster(orgMaster: string, organization: string): Promise<string> {
  return await sha256Hex(await deriveOrgSessionTokenFromMaster(orgMaster, organization));
}

/** Signs a session-sync HTTP push body with the organization's shared sync secret. */
export async function signSessionSyncPush(input: {
  readonly secret: string;
  readonly timestamp: number;
  readonly rawBody: string;
}): Promise<string> {
  const mac = await hmacSha256(encoder.encode(input.secret), `${input.timestamp}.${input.rawBody}`);
  return `v1=${toHex(mac)}`;
}

/** Verifies a signed session-sync HTTP push within the replay window using constant-time comparison. */
export async function verifySessionSyncPush(input: {
  readonly secret: string;
  readonly timestamp: number;
  readonly rawBody: string;
  readonly signature: string;
  readonly now: number;
}): Promise<boolean> {
  if (!Number.isSafeInteger(input.timestamp) || Math.abs(input.now - input.timestamp) > SESSION_SYNC_SIGNATURE_WINDOW_MS) {
    return false;
  }
  const expected = await signSessionSyncPush({ secret: input.secret, timestamp: input.timestamp, rawBody: input.rawBody });
  return constantTimeEqual(input.signature, expected);
}

/** Resolves the HTTP Actions endpoint (`POST /jive/session-sync`) for an organization's Convex server. */
export function syncUrlForServer(
  server: Pick<ConvexServer, "url">,
  maybeOverride: Option.Option<string> = Option.none(),
): Option.Option<string> {
  if (Option.isSome(maybeOverride)) {
    const override = maybeOverride.value.trim();
    if (!URL.canParse(override)) return Option.none();
    const parsed = new URL(override);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return Option.none();
    return Option.some(parsed.pathname === "/" || parsed.pathname === "" ? `${parsed.origin}${SESSION_SYNC_PATH}` : parsed.toString());
  }
  if (!URL.canParse(server.url)) return Option.none();
  const parsed = new URL(server.url);
  if (parsed.protocol === "https:" && parsed.hostname.endsWith(".convex.cloud")) {
    return Option.some(`https://${parsed.hostname.replace(/\.convex\.cloud$/, ".convex.site")}${SESSION_SYNC_PATH}`);
  }
  if (parsed.protocol === "https:" || parsed.protocol === "http:") {
    return Option.some(`${parsed.origin}${SESSION_SYNC_PATH}`);
  }
  return Option.none();
}
