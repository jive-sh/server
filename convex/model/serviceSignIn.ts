import { Array as Arr, Option } from "effect";

/**
 * First-party services on `*.jive.sh` origins that sign people in through `@jive-sh/server` (`signInRequests:openForService`).
 *
 * The server alone owns this list: a caller names its origin, never a display name. The `jive.sh` approval page shows
 * the verified `name` from this list, and after approval sends the browser back only to an `https:` URL on that
 * service's exact registered origin.
 */

export interface RegisteredService {
  readonly origin: string;
  readonly name: string;
}

export interface VerifiedServiceRequest {
  readonly name: string;
  readonly origin: string;
  readonly returnUrl: string;
}

/** Services on `*.jive.sh` origins allowed to open cross-origin sign-in requests through `@jive-sh/server`. */
export const REGISTERED_SERVICES: ReadonlyArray<RegisteredService> = [{ origin: "https://skill-sync.jive.sh", name: "Skill Sync" }];

export const UNLISTED_SERVICE_ORIGIN = "That service origin is not registered to sign in through Jive.";
export const INVALID_SERVICE_RETURN_URL = "The return address must be an https URL on the registered service's origin.";

const MAX_RETURN_URL_LENGTH = 2048;
const CONTROL_CHARACTERS = /[\p{Cc}\u2028\u2029]/u;
/** A canonical lowercase `*.jive.sh` hostname with one or more DNS labels before `.jive.sh`. */
const JIVE_SERVICE_HOSTNAME = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+jive\.sh$/;

/** Whether `origin` is a canonical `https://<subdomain>.jive.sh` origin with no port, path, userinfo or trailing slash. */
export function isJiveServiceOrigin(origin: string): boolean {
  if (origin !== origin.trim() || CONTROL_CHARACTERS.test(origin) || !origin.startsWith("https://")) return false;
  const host = origin.slice("https://".length);
  if (!JIVE_SERVICE_HOSTNAME.test(host) || !URL.canParse(origin)) return false;
  const parsed = new URL(origin);
  return parsed.protocol === "https:" && parsed.origin === origin && parsed.hostname === host && parsed.port === "";
}

/** Looks up a service by its exact canonical origin against the server's registered list. */
export const registeredServiceByOrigin = (
  origin: string,
  services: ReadonlyArray<RegisteredService> = REGISTERED_SERVICES,
): Option.Option<RegisteredService> => Arr.findFirst(services, (service) => isJiveServiceOrigin(service.origin) && service.origin === origin);

/**
 * Validates that `returnUrl` is an `https:` URL on `expectedOrigin`, refusing off-origin hosts, prefix/subdomain
 * bypasses, non-HTTPS schemes (`http:`, `javascript:`, `data:`, etc.), explicit ports, userinfo (`@`), backslashes,
 * relative URLs, control characters, and overly long strings. Returns the canonicalized URL when valid.
 */
export function validateServiceReturnUrl(returnUrl: string, expectedOrigin: string): Option.Option<string> {
  if (!isJiveServiceOrigin(expectedOrigin)) return Option.none();
  if (returnUrl.length === 0 || returnUrl.length > MAX_RETURN_URL_LENGTH) return Option.none();
  if (returnUrl !== returnUrl.trim() || CONTROL_CHARACTERS.test(returnUrl)) return Option.none();
  if (!returnUrl.startsWith("https://")) return Option.none();
  // Inspect the raw authority before the first `/`, `?`, or `#` so parser differentials never slip through.
  const rest = returnUrl.slice("https://".length);
  const authorityEnd = rest.search(/[/?#]/);
  const rawAuthority = authorityEnd === -1 ? rest : rest.slice(0, authorityEnd);
  if (rawAuthority.includes("\\") || rawAuthority.includes("@") || rawAuthority.includes(":")) return Option.none();
  if (!URL.canParse(returnUrl)) return Option.none();
  const parsed = new URL(returnUrl);
  if (parsed.protocol !== "https:" || parsed.username !== "" || parsed.password !== "" || parsed.port !== "") return Option.none();
  if (parsed.origin !== expectedOrigin) return Option.none();
  return Option.some(parsed.href);
}

/** Resolves a stored service request against the server's registered list and re-validates its return address. */
export function resolveRegisteredServiceRequest(
  input: { readonly origin: string; readonly returnUrl: string },
  services: ReadonlyArray<RegisteredService> = REGISTERED_SERVICES,
): Option.Option<VerifiedServiceRequest> {
  return Option.flatMap(registeredServiceByOrigin(input.origin, services), (service) =>
    Option.map(validateServiceReturnUrl(input.returnUrl, service.origin), (returnUrl) => ({
      name: service.name,
      origin: service.origin,
      returnUrl,
    })),
  );
}
