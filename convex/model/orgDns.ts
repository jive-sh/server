import { Array as Arr, Option, Schema } from "effect";
import { deploymentVariable } from "./deploymentVariables";
import { orgDomainOf } from "./organizationDomain";

/**
 * Automatic Cloudflare DNS CNAME provisioning for `<org-uuid>.org.jive.sh`.
 *
 * By default, each organization's `<uuid>.org.jive.sh` CNAME points to `ORG_DNS_CNAME_TARGET` (defaulting to
 * `org-proxy.jive.sh`) with Cloudflare proxying enabled (`proxied: true`). When `ORG_DNS_PROXIED=false`, the CNAME
 * instead points directly to the organization's Convex site hostname with `proxied: false`.
 *
 * When `CLOUDFLARE_API_TOKEN` or `CLOUDFLARE_ZONE_ID` is absent (for example in local/dev/test deployments), DNS
 * provisioning skips cleanly so organization creation never fails.
 */

export const DEFAULT_ORG_DNS_CNAME_TARGET = "org-proxy.jive.sh";
export const DEFAULT_CLOUDFLARE_API_BASE_URL = "https://api.cloudflare.com/client/v4";

export interface OrgDnsConfig {
  readonly apiToken: string;
  readonly zoneId: string;
  readonly proxied: boolean;
  readonly cnameTarget: string;
  readonly apiBaseUrl: string;
}

export interface OrgDnsTarget {
  readonly target: string;
  readonly proxied: boolean;
}

export type OrgDnsProvisionOutcome =
  | {
      readonly status: "created" | "updated" | "unchanged";
      readonly recordId: string;
      readonly domain: string;
      readonly target: string;
      readonly proxied: boolean;
    }
  | { readonly status: "skipped"; readonly reason: string }
  | { readonly status: "failed"; readonly reason: string };

const CloudflareDnsRecord = Schema.Struct({
  id: Schema.String,
  type: Schema.String,
  name: Schema.String,
  content: Schema.String,
  proxied: Schema.optionalKey(Schema.Boolean),
});

const CloudflareListResponse = Schema.Struct({
  success: Schema.Boolean,
  result: Schema.Array(CloudflareDnsRecord),
});

const CloudflareWriteResponse = Schema.Struct({
  success: Schema.Boolean,
  result: CloudflareDnsRecord,
});

/** Reads Cloudflare DNS provisioning configuration from Convex deployment environment variables. */
export function orgDnsConfig(): Option.Option<OrgDnsConfig> {
  const maybeApiToken = deploymentVariable("CLOUDFLARE_API_TOKEN");
  const maybeZoneId = deploymentVariable("CLOUDFLARE_ZONE_ID");
  if (Option.isNone(maybeApiToken) || Option.isNone(maybeZoneId)) return Option.none();
  const proxied = !Option.contains(deploymentVariable("ORG_DNS_PROXIED"), "false");
  const cnameTarget = Option.getOrElse(deploymentVariable("ORG_DNS_CNAME_TARGET"), () => DEFAULT_ORG_DNS_CNAME_TARGET);
  const apiBaseUrl = Option.getOrElse(deploymentVariable("CLOUDFLARE_API_BASE_URL"), () => DEFAULT_CLOUDFLARE_API_BASE_URL).replace(/\/+$/, "");
  return Option.some({
    apiToken: maybeApiToken.value,
    zoneId: maybeZoneId.value,
    proxied,
    cnameTarget,
    apiBaseUrl,
  });
}

/** Resolves the DNS CNAME target and Cloudflare proxy flag for an organization. */
export function resolveOrgDnsTarget(input: {
  readonly config: OrgDnsConfig;
  readonly maybeConvexSiteHost: Option.Option<string>;
}): Option.Option<OrgDnsTarget> {
  if (input.config.proxied) {
    return Option.some({ target: input.config.cnameTarget, proxied: true });
  }
  return Option.map(input.maybeConvexSiteHost, (host) => ({
    target: host,
    proxied: false,
  }));
}

function cloudflareHeaders(apiToken: string): Record<string, string> {
  return {
    authorization: `Bearer ${apiToken}`,
    "content-type": "application/json",
  };
}

/**
 * Idempotently creates or updates the Cloudflare CNAME record `<org-uuid>.org.jive.sh`.
 * Never throws on API or network errors; instead returns `{ status: "failed", reason }`.
 */
export async function upsertOrgDnsCname(input: {
  readonly config: OrgDnsConfig;
  readonly uuid: string;
  readonly target: OrgDnsTarget;
}): Promise<OrgDnsProvisionOutcome> {
  const domain = orgDomainOf(input.uuid);
  const { apiBaseUrl, apiToken, zoneId } = input.config;
  const { target, proxied } = input.target;
  const zoneRecordsUrl = `${apiBaseUrl}/zones/${encodeURIComponent(zoneId)}/dns_records`;
  const headers = cloudflareHeaders(apiToken);

  try {
    const query = new URLSearchParams({
      type: "CNAME",
      name: domain,
    }).toString();
    const listResponse = await fetch(`${zoneRecordsUrl}?${query}`, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(15_000),
    });
    if (!listResponse.ok) {
      return {
        status: "failed",
        reason: `Cloudflare DNS lookup returned HTTP ${listResponse.status}.`,
      };
    }
    const maybeList = Schema.decodeUnknownOption(CloudflareListResponse)(await listResponse.json());
    if (Option.isNone(maybeList) || !maybeList.value.success) {
      return {
        status: "failed",
        reason: "Cloudflare DNS lookup returned an unexpected response.",
      };
    }

    const maybeExisting = Arr.findFirst(maybeList.value.result, (record) => record.type === "CNAME" && record.name.toLowerCase() === domain.toLowerCase());

    const payload = JSON.stringify({
      type: "CNAME",
      name: domain,
      content: target,
      proxied,
      ttl: 1,
    });

    if (Option.isSome(maybeExisting)) {
      const existing = maybeExisting.value;
      const existingProxied = Option.getOrElse(Option.fromUndefinedOr(existing.proxied), () => false);
      if (existing.content.toLowerCase() === target.toLowerCase() && existingProxied === proxied) {
        return {
          status: "unchanged",
          recordId: existing.id,
          domain,
          target,
          proxied,
        };
      }
      const updateResponse = await fetch(`${zoneRecordsUrl}/${encodeURIComponent(existing.id)}`, {
        method: "PUT",
        headers,
        body: payload,
        signal: AbortSignal.timeout(15_000),
      });
      if (!updateResponse.ok) {
        return {
          status: "failed",
          reason: `Cloudflare DNS update returned HTTP ${updateResponse.status}.`,
        };
      }
      const maybeUpdated = Schema.decodeUnknownOption(CloudflareWriteResponse)(await updateResponse.json());
      if (Option.isNone(maybeUpdated) || !maybeUpdated.value.success) {
        return {
          status: "failed",
          reason: "Cloudflare DNS update returned an unexpected response.",
        };
      }
      return {
        status: "updated",
        recordId: maybeUpdated.value.result.id,
        domain,
        target,
        proxied,
      };
    }

    const createResponse = await fetch(zoneRecordsUrl, {
      method: "POST",
      headers,
      body: payload,
      signal: AbortSignal.timeout(15_000),
    });
    if (!createResponse.ok) {
      return {
        status: "failed",
        reason: `Cloudflare DNS create returned HTTP ${createResponse.status}.`,
      };
    }
    const maybeCreated = Schema.decodeUnknownOption(CloudflareWriteResponse)(await createResponse.json());
    if (Option.isNone(maybeCreated) || !maybeCreated.value.success) {
      return {
        status: "failed",
        reason: "Cloudflare DNS create returned an unexpected response.",
      };
    }
    return {
      status: "created",
      recordId: maybeCreated.value.result.id,
      domain,
      target,
      proxied,
    };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return {
      status: "failed",
      reason: `Cloudflare DNS request failed: ${reason}`,
    };
  }
}
