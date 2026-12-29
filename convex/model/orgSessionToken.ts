import { Option } from "effect";
import {
  ORG_MASTER_LABEL,
  ORG_SESSION_LABEL_PREFIX,
  ORG_SESSION_TOKEN_PREFIX,
  deriveOrgMaster,
  deriveOrgSessionToken,
  deriveOrgSessionTokenFromMaster,
} from "../../client-exports";
import type { ConvexServer } from "./convexServers";
import { sha256Hex } from "./tokens";

export { ORG_MASTER_LABEL, ORG_SESSION_LABEL_PREFIX, ORG_SESSION_TOKEN_PREFIX, deriveOrgMaster, deriveOrgSessionToken, deriveOrgSessionTokenFromMaster };

/**
 * Domain-separated per-organization session credentials and signed session-sync pushes.
 *
 * `@jive-sh/server` seals `orgMaster` at sign-in (or lazily on first authenticated use for pre-0.75.0 sessions) and
 * never stores the raw `sessionToken`. Even with `orgMaster`, the core `sessionToken` cannot be recovered. Each
 * organization receives only `orgTokenHash` (never `sessionToken`, `orgMaster`, or another organization's token),
 * preventing replay against `@jive-sh/server` or any other organization.
 */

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

/** Computes `SHA-256(orgToken)` hex from a session's organization master secret. */
export async function orgSessionTokenHashFromMaster(orgMaster: string, organization: string): Promise<string> {
  return await sha256Hex(await deriveOrgSessionTokenFromMaster(orgMaster, organization));
}

/** Signs a session-sync HTTP push body with the organization's shared sync secret. */
export async function signSessionSyncPush(input: { readonly secret: string; readonly timestamp: number; readonly rawBody: string }): Promise<string> {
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
export function syncUrlForServer(server: Pick<ConvexServer, "url">, maybeOverride: Option.Option<string> = Option.none()): Option.Option<string> {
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
