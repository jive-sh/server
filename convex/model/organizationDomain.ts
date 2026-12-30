import { Option } from "effect";

/**
 * Immutable organization domain identity: every organization gets a permanent lowercase RFC-4122 UUID
 * (`organizations.uuid`) and a stable subdomain `<uuid>.org.jive.sh` (`orgDomainOf`), independent of display-name
 * changes or underlying Convex deployment URLs.
 */

export const ORG_DOMAIN_SUFFIX = "org.jive.sh";
export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Whether `value` is a canonical lowercase RFC-4122 organization UUID. */
export const isOrganizationUuid = (value: string): boolean => UUID_PATTERN.test(value);

/** Normalizes a candidate UUID string, returning `Option.none()` when it does not match `UUID_PATTERN`. */
export const parseOrganizationUuid = (value: string): Option.Option<string> => {
  const normalized = value.trim().toLowerCase();
  return isOrganizationUuid(normalized) ? Option.some(normalized) : Option.none();
};

/** The stable hostname for an organization (`<org-uuid>.org.jive.sh`). */
export const orgDomainOf = (uuid: string): string => `${uuid}.${ORG_DOMAIN_SUFFIX}`;

/** The stable HTTPS base URL for an organization (`https://<org-uuid>.org.jive.sh`). */
export const orgBaseUrlOf = (uuid: string): string => `https://${orgDomainOf(uuid)}`;

/** Generates a new canonical lowercase RFC-4122 UUID for a newly created organization. */
export const generateOrganizationUuid = (): string => crypto.randomUUID().toLowerCase();

/**
 * Derives an organization's HTTP action origin URL from its stored Convex server address:
 * - Managed / Convex Cloud URLs (`https://<deployment>.convex.cloud`) map to `https://<deployment>.convex.site`.
 * - Self-hosted HTTP(S) URLs normalize to their origin (`protocol + "//" + host`).
 */
export const convexSiteUrlOf = (serverUrl: string): Option.Option<string> => {
  if (!URL.canParse(serverUrl)) return Option.none();
  const parsed = new URL(serverUrl);
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return Option.none();
  if (parsed.protocol === "https:" && parsed.hostname.endsWith(".convex.cloud")) {
    return Option.some(`https://${parsed.hostname.replace(/\.convex\.cloud$/, ".convex.site")}`);
  }
  return Option.some(parsed.origin);
};

/** The hostname portion of `convexSiteUrlOf(serverUrl)`, used for unproxied CNAME DNS targets. */
export const convexSiteHostOf = (serverUrl: string): Option.Option<string> => Option.map(convexSiteUrlOf(serverUrl), (siteUrl) => new URL(siteUrl).hostname);
