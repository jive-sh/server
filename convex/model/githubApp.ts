import { Effect, Option, Result, Schema, SchemaIssue, pipe } from "effect";
import { REGISTRATIONS } from "./registrations";
import { toBase64Url } from "./tokens";

/**
 * Jive's GitHub App, the GitHub connector's credential (`githubConnector.ts`): one app, owned by the jive-sh GitHub
 * organization, which each GitHub organization installs once, and from whose private key Jive mints installation
 * tokens limited to one repository and the permissions one caller needs, each lasting an hour. Created through
 * GitHub's manifest flow (`githubApp.ts`), so no person copies a credential: GitHub hands the key to Jive's server.
 * Docs: https://docs.github.com/en/apps/sharing-github-apps/registering-a-github-app-from-a-manifest
 */

/** Where GitHub's REST API is: `GITHUB_API_URL` in tests, which serve a fake. */
export const githubApiUrl = (): string => process.env.GITHUB_API_URL ?? "https://api.github.com";

/** The REST API version the response shapes below were read from. */
const GITHUB_API_VERSION = "2022-11-28";

/** The GitHub organization that owns Jive's GitHub App: the GitHub account the jive-sh organization is bound to. */
export const JIVE_GITHUB_OWNER: { readonly id: string; readonly login: string } = (() => {
  const registration = REGISTRATIONS.find((candidate) => candidate.organizationName === "jive-sh");
  if (registration === undefined || Option.isNone(registration.githubOwner)) throw new Error("the jive-sh registration names no GitHub owner");
  return registration.githubOwner.value;
})();

/** The app's name on GitHub, which its slug, `jive-connector`, comes from. */
export const GITHUB_APP_NAME = "Jive Connector";

/**
 * Every permission an installation token Jive mints may carry, the app's whole grant, which an organization accepts
 * when it installs the app: a token can't hold a permission the app wasn't granted. Each is what one caller uses:
 * - `contents: write` and `pages: read`: a GitHub Pages deploy pushing `gh-pages` and waiting for its build
 *   (jive-abstract-app-github-pages);
 * - `checks: read` and `actions: read`: a worker reading a commit's check runs and its Actions runs
 *   (open-empires-organization's code host).
 * GitHub adds `metadata: read` to every app.
 */
export const GITHUB_APP_PERMISSIONS = { contents: "write", pages: "read", checks: "read", actions: "read" } as const;

export type GithubPermission = keyof typeof GITHUB_APP_PERMISSIONS;
export type GithubPermissions = Partial<Record<GithubPermission, "read" | "write">>;

/**
 * The manifest GitHub registers the app from. Public, so other GitHub organizations can install it; no webhook,
 * since Jive acts only when asked; `redirect_url` is where GitHub sends the person with the code Jive exchanges.
 */
export function githubAppManifest(input: { readonly siteUrl: string }) {
  return {
    name: GITHUB_APP_NAME,
    url: "https://jive.sh",
    description: "Jive holds this app's key and mints short-lived tokens limited to one repository and the permissions one pipeline step or worker needs, so no repository keeps a GitHub token of its own.",
    hook_attributes: { url: `${input.siteUrl}/github-app/webhook`, active: false },
    redirect_url: `${input.siteUrl}/github-app/created`,
    public: true,
    default_permissions: GITHUB_APP_PERMISSIONS,
    default_events: [],
  };
}

/** Where a person installs the app on one of their GitHub organizations. */
export const installUrlFor = (slug: string): string => `https://github.com/apps/${slug}/installations/new`;

// --- The app's key -------------------------------------------------------------------------------------------------

function derLength(length: number): Uint8Array {
  if (length < 0x80) return Uint8Array.of(length);
  const bytes: Array<number> = [];
  for (let rest = length; rest > 0; rest = Math.floor(rest / 256)) bytes.unshift(rest % 256);
  return Uint8Array.of(0x80 | bytes.length, ...bytes);
}

function der(tag: number, ...contents: ReadonlyArray<Uint8Array>): Uint8Array {
  const body = new Uint8Array(contents.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of contents) {
    body.set(part, offset);
    offset += part.length;
  }
  const length = derLength(body.length);
  const out = new Uint8Array(1 + length.length + body.length);
  out[0] = tag;
  out.set(length, 1);
  out.set(body, 1 + length.length);
  return out;
}

/** `rsaEncryption`, OID 1.2.840.113549.1.1.1, with its NULL parameters: PKCS#8's algorithm for an RSA key. */
const RSA_ALGORITHM_IDENTIFIER = der(0x30, Uint8Array.of(0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01), Uint8Array.of(0x05, 0x00));

/**
 * The PKCS#8 form, base64, of the private key GitHub hands over as a PKCS#1 PEM (`BEGIN RSA PRIVATE KEY`), since Web
 * Crypto, which Convex's runtime has, imports only PKCS#8. A PKCS#8 PEM is passed through. Fails for anything else.
 */
export function pkcs8FromGithubPem(pem: string): string {
  const match = pem.trim().match(/^-----BEGIN (RSA )?PRIVATE KEY-----([\s\S]+?)-----END (RSA )?PRIVATE KEY-----$/);
  if (match === null || match[1] !== match[3]) throw new Error("GitHub's private key is not a PEM RSA private key");
  const body = match[2]!.replace(/\s+/g, "");
  if (match[1] === undefined) return body;
  const pkcs1 = Uint8Array.from(atob(body), (character) => character.charCodeAt(0));
  const pkcs8 = der(0x30, Uint8Array.of(0x02, 0x01, 0x00), RSA_ALGORITHM_IDENTIFIER, der(0x04, pkcs1));
  let binary = "";
  for (const byte of pkcs8) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/**
 * The JWT the app authenticates as (RS256, issued 60 seconds in the past against clock drift, expiring in 9 minutes,
 * under GitHub's 10-minute limit): https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-json-web-token-jwt-for-a-github-app
 */
export async function githubAppJwt(input: { readonly appId: number; readonly privateKeyPkcs8: string; readonly nowSeconds: number }): Promise<string> {
  const key = await crypto.subtle.importKey(
    "pkcs8",
    Uint8Array.from(atob(input.privateKeyPkcs8), (character) => character.charCodeAt(0)),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const encode = (value: unknown) => toBase64Url(new TextEncoder().encode(JSON.stringify(value)));
  const signingInput = `${encode({ alg: "RS256", typ: "JWT" })}.${encode({ iat: input.nowSeconds - 60, exp: input.nowSeconds + 9 * 60, iss: String(input.appId) })}`;
  const signature = new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(signingInput)));
  return `${signingInput}.${toBase64Url(signature)}`;
}

// --- GitHub's REST API ---------------------------------------------------------------------------------------------

const formatIssue = SchemaIssue.makeFormatterDefault();

async function decode<A>(schema: Schema.Codec<A, unknown>, value: unknown, purpose: string): Promise<A> {
  const decoded = await Effect.runPromise(Effect.result(pipe(Schema.decodeUnknownEffect(schema)(value), Effect.mapError((e) => formatIssue(e.issue)))));
  if (Result.isFailure(decoded)) throw new Error(`GitHub's answer to ${purpose} is not in the shape Jive reads: ${decoded.failure}`);
  return decoded.success;
}

/** One request; answers the status and JSON for a success or a 404, and fails naming the call and GitHub's message for any other status. */
async function request(input: {
  readonly method: "GET" | "POST";
  readonly path: string;
  readonly maybeJwt: Option.Option<string>;
  readonly body?: unknown;
  readonly purpose: string;
}): Promise<{ readonly status: number; readonly json: unknown }> {
  const response = await fetch(`${githubApiUrl()}${input.path}`, {
    method: input.method,
    headers: {
      accept: "application/vnd.github+json",
      "x-github-api-version": GITHUB_API_VERSION,
      "user-agent": "jive-server",
      ...(Option.isSome(input.maybeJwt) ? { authorization: `Bearer ${input.maybeJwt.value}` } : {}),
      ...(input.body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(input.body === undefined ? {} : { body: JSON.stringify(input.body) }),
  });
  const json: unknown = await response.json().catch(() => null);
  if (response.ok || response.status === 404) return { status: response.status, json };
  const message = typeof json === "object" && json !== null && "message" in json && typeof json.message === "string" ? json.message : "";
  throw new Error(`GitHub refused ${input.purpose} (${input.method} ${input.path}) with HTTP ${response.status}${message === "" ? "" : `: ${message}`}`);
}

const Account = Schema.Struct({ id: Schema.Number, login: Schema.String });

/** The app GitHub registered from the manifest, with its key. `pem` is secret. */
export interface CreatedGithubApp {
  readonly appId: number;
  readonly slug: string;
  readonly owner: { readonly id: string; readonly login: string };
  readonly pem: string;
}

/** Exchanges the manifest flow's code for the app it registered (no authentication: the code is the proof). */
export async function convertManifestCode(code: string): Promise<CreatedGithubApp> {
  if (!/^[A-Za-z0-9_-]{1,200}$/.test(code)) throw new Error("the code GitHub sent back is not a manifest code");
  const { status, json } = await request({ method: "POST", path: `/app-manifests/${code}/conversions`, maybeJwt: Option.none(), purpose: "exchanging the manifest code" });
  if (status === 404) throw new Error("GitHub knows no such manifest code: it expired (an hour) or was already exchanged");
  const app = await decode(Schema.Struct({ id: Schema.Number, slug: Schema.String, owner: Account, pem: Schema.String }), json, "exchanging the manifest code");
  return { appId: app.id, slug: app.slug, owner: { id: String(app.owner.id), login: app.owner.login }, pem: app.pem };
}

/** An installation of the app on one GitHub account. */
export interface GithubInstallation {
  readonly installationId: number;
  readonly account: { readonly id: string; readonly login: string };
}

const Installation = Schema.Struct({ id: Schema.Number, account: Account });

/** The installation that covers `owner/name`, if the app is installed there with access to it. */
export async function repositoryInstallation(input: { readonly jwt: string; readonly owner: string; readonly name: string }): Promise<Option.Option<GithubInstallation>> {
  const { status, json } = await request({
    method: "GET",
    path: `/repos/${encodeURIComponent(input.owner)}/${encodeURIComponent(input.name)}/installation`,
    maybeJwt: Option.some(input.jwt),
    purpose: `finding the installation for ${input.owner}/${input.name}`,
  });
  if (status === 404) return Option.none();
  const installation = await decode(Installation, json, `finding the installation for ${input.owner}/${input.name}`);
  return Option.some({ installationId: installation.id, account: { id: String(installation.account.id), login: installation.account.login } });
}

/** Every installation of the app. */
export async function listInstallations(jwt: string): Promise<ReadonlyArray<GithubInstallation>> {
  const { json } = await request({ method: "GET", path: "/app/installations?per_page=100", maybeJwt: Option.some(jwt), purpose: "listing the app's installations" });
  const installations = await decode(Schema.Array(Installation), json, "listing the app's installations");
  return installations.map((installation) => ({ installationId: installation.id, account: { id: String(installation.account.id), login: installation.account.login } }));
}

/** An installation token: secret, valid until `expiresAt` (an hour after it was minted). */
export interface InstallationToken {
  readonly token: string;
  readonly expiresAt: string;
}

/** Mints a token of `installationId` limited to the one repository `name` and exactly `permissions`. */
export async function mintInstallationToken(input: {
  readonly jwt: string;
  readonly installationId: number;
  readonly name: string;
  readonly permissions: GithubPermissions;
}): Promise<InstallationToken> {
  const { status, json } = await request({
    method: "POST",
    path: `/app/installations/${input.installationId}/access_tokens`,
    maybeJwt: Option.some(input.jwt),
    body: { repositories: [input.name], permissions: input.permissions },
    purpose: `minting a token for ${input.name}`,
  });
  if (status === 404) throw new Error(`GitHub knows no installation ${input.installationId} of the app`);
  const minted = await decode(Schema.Struct({ token: Schema.String, expires_at: Schema.String }), json, `minting a token for ${input.name}`);
  return { token: minted.token, expiresAt: minted.expires_at };
}
