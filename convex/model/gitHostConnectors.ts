import { v, type Infer } from "convex/values";
import { Array as Arr, Effect, Option, Result, Schema, String as Str, pipe } from "effect";
import { EVERY_RESOURCE_TYPE, githubIdentity } from "jive-connector-github";
import { wireDeclaration } from "./connectorSignInDrivers";
import type { ConnectDeclaration } from "./connectorSignInContract";
import type { DeployingRepository } from "./codeRepositories";
import { openWithDeploymentKey, sealWithDeploymentKey, type SealedValue } from "./sealing";
import { starterOrganizationFiles, type StarterGitHostConnector } from "./starterOrganization";
import { fromBase64, toBase64 } from "./tokens";

/** Strict TTL for pending `git-host` connections held during organization creation: 30 minutes. */
export const PENDING_CONNECTION_TTL_MS = 30 * 60 * 1000;

/**
 * The GitHub CLI's OAuth app (same client `jive-connector-github` uses, published by cli/cli's
 * `internal/authflow/flow.go` as safe for source): consent page names "GitHub CLI".
 */
const OAUTH_CLIENT_ID = "178c6fc778ccc68e1d6a";
const OAUTH_CLIENT_SECRET = "34ddeff2b558a23d38fba8a6de74f086ede1cc0b";
const EXPIRING_TOKEN_SCOPE = "offline_access";

/** Resource types enabled on a GitHub `git-host` connector sign-in with `["repo", "read:org"]`. */
const GITHUB_SCOPES = ["repo", "read:org"] as const;
const GITHUB_RESOURCES = EVERY_RESOURCE_TYPE;

const GITHUB_RESOURCE_PERMISSIONS = [
  { provider: "git-host", resourceType: "organization", label: "Organizations", description: "Read GitHub organizations your account belongs to." },
  { provider: "git-host", resourceType: "repository", label: "Repositories", description: "Read and commit to repositories you can push to." },
  { provider: "git-host", resourceType: "pullRequest", label: "Pull requests", description: "Read and manage pull requests in your repositories." },
  { provider: "static-site-host", resourceType: "site", label: "GitHub Pages sites", description: "Publish static sites to GitHub Pages." },
] as const;

export interface GitHostConnectorSpec extends StarterGitHostConnector {
  readonly name: string;
  readonly connect: ConnectDeclaration;
  readonly resources: ReadonlyArray<{ readonly provider: string; readonly resourceType: string }>;
  readonly resourcePermissions: ReadonlyArray<{
    readonly provider: string;
    readonly resourceType: string;
    readonly label: string;
    readonly description: string;
  }>;
}

const GITHUB_CONNECTOR_SPEC: GitHostConnectorSpec = {
  system: githubIdentity.system,
  name: githubIdentity.name,
  mount: "github",
  packageName: "jive-connector-github",
  packageVersion: "0.13.0",
  identityExport: "githubIdentity",
  configEnv: { REQUIRE_ACCOUNT_ACTIVATION: "true" },
  connect: wireDeclaration(githubIdentity.signIn.declaration),
  resources: GITHUB_RESOURCES,
  resourcePermissions: GITHUB_RESOURCE_PERMISSIONS,
};

/** Registry of `git-host` connectors available during organization creation. Extensible to future `git-host` packages. */
const GIT_HOST_CONNECTORS: ReadonlyArray<GitHostConnectorSpec> = [GITHUB_CONNECTOR_SPEC];

export const gitHostConnectorOptions = (): ReadonlyArray<GitHostConnectorSpec> => GIT_HOST_CONNECTORS;

export const gitHostConnectorFor = (system: string): Option.Option<GitHostConnectorSpec> =>
  Arr.findFirst(GIT_HOST_CONNECTORS, (spec) => spec.system === system);

export const pendingRepository = v.object({
  owner: v.string(),
  name: v.string(),
  fullName: v.string(),
  immutableId: v.string(),
  ownerImmutableId: v.string(),
  ownerType: v.union(v.literal("user"), v.literal("organization")),
  visibility: v.union(v.literal("public"), v.literal("private")),
  defaultBranch: v.string(),
  url: v.string(),
  canPush: v.boolean(),
});
export type PendingRepository = Infer<typeof pendingRepository>;

const SealedDeviceCodePayload = Schema.fromJsonString(
  Schema.Struct({
    accountId: Schema.String,
    system: Schema.String,
    requestId: Schema.String,
    deviceCode: Schema.String,
  }),
);

const SealedCredentialPayload = Schema.fromJsonString(
  Schema.Struct({
    accountId: Schema.String,
    system: Schema.String,
    blob: Schema.String,
  }),
);

const StoredGitHubToken = Schema.fromJsonString(
  Schema.Struct({
    accessToken: Schema.String,
    refreshToken: Schema.OptionFromNullOr(Schema.String),
    scopes: Schema.Array(Schema.String),
  }),
);
const encodeStoredGitHubToken = Schema.encodeSync(StoredGitHubToken);
const decodeStoredGitHubToken = Schema.decodeUnknownOption(StoredGitHubToken);

export async function sealPendingDeviceCode(input: {
  readonly accountId: string;
  readonly system: string;
  readonly requestId: string;
  readonly deviceCode: string;
}): Promise<Option.Option<SealedValue>> {
  const plaintext = Schema.encodeSync(SealedDeviceCodePayload)(input);
  const sealed = await Effect.runPromise(Effect.result(sealWithDeploymentKey(plaintext)));
  return Result.isSuccess(sealed) ? Option.some(sealed.success) : Option.none();
}

export async function openPendingDeviceCode(input: {
  readonly sealed: SealedValue;
  readonly accountId: string;
  readonly system: string;
  readonly requestId: string;
}): Promise<Option.Option<string>> {
  const opened = await Effect.runPromise(Effect.result(openWithDeploymentKey(input.sealed)));
  if (Result.isFailure(opened)) return Option.none();
  return pipe(
    Schema.decodeUnknownOption(SealedDeviceCodePayload)(opened.success),
    Option.filter((payload) => payload.accountId === input.accountId && payload.system === input.system && payload.requestId === input.requestId),
    Option.map((payload) => payload.deviceCode),
  );
}

export async function sealPendingCredential(input: {
  readonly accountId: string;
  readonly system: string;
  readonly blob: string;
}): Promise<Option.Option<SealedValue>> {
  const plaintext = Schema.encodeSync(SealedCredentialPayload)(input);
  const sealed = await Effect.runPromise(Effect.result(sealWithDeploymentKey(plaintext)));
  return Result.isSuccess(sealed) ? Option.some(sealed.success) : Option.none();
}

export async function openPendingCredential(input: {
  readonly sealed: SealedValue;
  readonly accountId: string;
  readonly system: string;
}): Promise<Option.Option<string>> {
  const opened = await Effect.runPromise(Effect.result(openWithDeploymentKey(input.sealed)));
  if (Result.isFailure(opened)) return Option.none();
  return pipe(
    Schema.decodeUnknownOption(SealedCredentialPayload)(opened.success),
    Option.filter((payload) => payload.accountId === input.accountId && payload.system === input.system),
    Option.map((payload) => payload.blob),
  );
}

const githubOAuthBase = (): string =>
  Option.getOrElse(Option.filter(Option.fromUndefinedOr(process.env["GITHUB_OAUTH_URL"]), Str.isNonEmpty), () => "https://github.com");

const githubApiBase = (): string =>
  Option.getOrElse(Option.filter(Option.fromUndefinedOr(process.env["GITHUB_API_URL"]), Str.isNonEmpty), () => "https://api.github.com");

const GITHUB_VERIFICATION_URL = "https://github.com/login/device";

const DeviceCodeResponse = Schema.fromJsonString(
  Schema.Struct({
    device_code: Schema.String,
    user_code: Schema.String,
    verification_uri: Schema.String,
    interval: Schema.Number,
    expires_in: Schema.Number,
  }),
);

const DeviceTokenResponse = Schema.fromJsonString(
  Schema.Struct({
    access_token: Schema.OptionFromOptionalKey(Schema.String),
    token_type: Schema.OptionFromOptionalKey(Schema.String),
    scope: Schema.OptionFromOptionalKey(Schema.String),
    expires_in: Schema.OptionFromOptionalKey(Schema.Number),
    refresh_token: Schema.OptionFromOptionalKey(Schema.String),
    error: Schema.OptionFromOptionalKey(Schema.String),
  }),
);

const GitHubUser = Schema.fromJsonString(Schema.Struct({ id: Schema.Number, login: Schema.String }));

const GitHubOrg = Schema.Struct({ login: Schema.String, id: Schema.Number });
const GitHubOrgs = Schema.fromJsonString(Schema.Array(GitHubOrg));

const GitHubRepo = Schema.Struct({
  id: Schema.Int.check(Schema.isGreaterThan(0)),
  name: Schema.String,
  full_name: Schema.String,
  owner: Schema.Struct({
    login: Schema.String,
    id: Schema.Int.check(Schema.isGreaterThan(0)),
    type: Schema.OptionFromOptionalKey(Schema.String),
  }),
  private: Schema.OptionFromOptionalKey(Schema.Boolean),
  visibility: Schema.OptionFromOptionalKey(Schema.String),
  default_branch: Schema.String,
  html_url: Schema.String,
  archived: Schema.OptionFromOptionalKey(Schema.Boolean),
  permissions: Schema.OptionFromOptionalKey(Schema.Struct({ push: Schema.OptionFromOptionalKey(Schema.Boolean) })),
});
type GitHubRepo = typeof GitHubRepo.Type;
const GitHubRepoJson = Schema.fromJsonString(GitHubRepo);
const GitHubReposJson = Schema.fromJsonString(Schema.Array(GitHubRepo));

const GitHubContentFile = Schema.fromJsonString(
  Schema.Struct({
    type: Schema.String,
    encoding: Schema.OptionFromOptionalKey(Schema.String),
    content: Schema.OptionFromOptionalKey(Schema.String),
  }),
);

const GitHubRef = Schema.fromJsonString(Schema.Struct({ object: Schema.Struct({ sha: Schema.String }) }));
const GitHubCommit = Schema.fromJsonString(Schema.Struct({ sha: Schema.String, tree: Schema.Struct({ sha: Schema.String }) }));
const GitHubCreatedTree = Schema.fromJsonString(Schema.Struct({ sha: Schema.String }));
const GitHubCreatedCommit = Schema.fromJsonString(Schema.Struct({ sha: Schema.String }));
const GitHubPutContentResult = Schema.fromJsonString(Schema.Struct({ commit: Schema.Struct({ sha: Schema.String }) }));

const PackageManifestOrg = Schema.fromJsonString(
  Schema.Struct({
    jive: Schema.OptionFromOptionalKey(
      Schema.Struct({
        organization: Schema.OptionFromOptionalKey(Schema.Struct({ name: Schema.OptionFromOptionalKey(Schema.String) })),
      }),
    ),
  }),
);

const GITHUB_HEADERS = {
  accept: "application/vnd.github+json",
  "x-github-api-version": "2022-11-28",
  "user-agent": "jive-server",
};

const scopeNamesOf = (scope: string): ReadonlyArray<string> => scope.split(/[\s,]+/).filter((name) => name !== "" && name !== EXPIRING_TOKEN_SCOPE);

const scopesMatch = (granted: ReadonlyArray<string>, asked: ReadonlyArray<string>): boolean => {
  const set = new Set(granted);
  return set.size === asked.length && asked.every((scope) => set.has(scope));
};

export async function revokeGitHubToken(accessToken: string): Promise<void> {
  if (accessToken === "") return;
  const credentials = toBase64(new TextEncoder().encode(`${OAUTH_CLIENT_ID}:${OAUTH_CLIENT_SECRET}`));
  await fetch(`${githubApiBase()}/applications/${OAUTH_CLIENT_ID}/token`, {
    method: "DELETE",
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
    headers: { ...GITHUB_HEADERS, authorization: `Basic ${credentials}`, "content-type": "application/json" },
    body: JSON.stringify({ access_token: accessToken }),
  }).catch(() => {});
}

export type StartDeviceOutcome =
  | {
      readonly status: "started";
      readonly deviceCode: string;
      readonly userCode: string;
      readonly verificationUrl: string;
      readonly expiresAt: number;
      readonly pollAfterMs: number;
    }
  | { readonly status: "refused"; readonly reason: string };

export async function startGitHubDeviceSignIn(): Promise<StartDeviceOutcome> {
  const startedAt = Date.now();
  const scope = [...GITHUB_SCOPES, EXPIRING_TOKEN_SCOPE].join(" ");
  let response: Response;
  try {
    response = await fetch(`${githubOAuthBase()}/login/device/code`, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
      headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded", "user-agent": "jive-server" },
      body: new URLSearchParams({ client_id: OAUTH_CLIENT_ID, scope }).toString(),
    });
  } catch {
    return { status: "refused", reason: "Could not reach GitHub to start authorization." };
  }
  if (!response.ok) return { status: "refused", reason: "GitHub refused to start authorization." };
  const maybeGrant = Schema.decodeUnknownOption(DeviceCodeResponse)(await response.text());
  if (Option.isNone(maybeGrant)) return { status: "refused", reason: "GitHub returned an invalid device authorization response." };
  const grant = maybeGrant.value;
  if (
    grant.verification_uri !== GITHUB_VERIFICATION_URL ||
    !/^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(grant.user_code) ||
    !/^[A-Za-z0-9_-]{1,128}$/.test(grant.device_code) ||
    !Number.isSafeInteger(grant.interval) ||
    grant.interval < 1 ||
    grant.interval > 900 ||
    !Number.isSafeInteger(grant.expires_in) ||
    grant.expires_in < 1 ||
    grant.expires_in > 900
  ) {
    return { status: "refused", reason: "GitHub returned an invalid device authorization request." };
  }
  return {
    status: "started",
    deviceCode: grant.device_code,
    userCode: grant.user_code,
    verificationUrl: grant.verification_uri,
    expiresAt: startedAt + grant.expires_in * 1000,
    pollAfterMs: grant.interval * 1000,
  };
}

export type PollDeviceOutcome =
  | { readonly status: "pending"; readonly slowDown: boolean }
  | { readonly status: "expired" }
  | { readonly status: "denied"; readonly reason: string }
  | { readonly status: "refused"; readonly reason: string }
  | {
      readonly status: "connected";
      readonly blob: string;
      readonly account: { readonly id: string; readonly name: string };
      readonly maybeTokenExpiresAt: Option.Option<number>;
      readonly refreshable: boolean;
    };

export async function pollGitHubDeviceSignIn(deviceCode: string): Promise<PollDeviceOutcome> {
  const askedAt = Date.now();
  let response: Response;
  try {
    response = await fetch(`${githubOAuthBase()}/login/oauth/access_token`, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
      headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded", "user-agent": "jive-server" },
      body: new URLSearchParams({
        client_id: OAUTH_CLIENT_ID,
        client_secret: OAUTH_CLIENT_SECRET,
        device_code: deviceCode,
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      }).toString(),
    });
  } catch {
    return { status: "refused", reason: "Could not reach GitHub to complete authorization." };
  }
  if (!response.ok) return { status: "refused", reason: "GitHub refused to complete authorization." };
  const maybeBody = Schema.decodeUnknownOption(DeviceTokenResponse)(await response.text());
  if (Option.isNone(maybeBody)) return { status: "refused", reason: "GitHub returned an unreadable authorization response." };
  const body = maybeBody.value;
  if (Option.isSome(body.error)) {
    switch (body.error.value) {
      case "authorization_pending":
        return { status: "pending", slowDown: false };
      case "slow_down":
        return { status: "pending", slowDown: true };
      case "access_denied":
        return { status: "denied", reason: "GitHub authorization was declined." };
      case "expired_token":
      case "token_expired":
        return { status: "expired" };
      default:
        return { status: "refused", reason: "GitHub refused authorization. Start again." };
    }
  }
  if (Option.isNone(body.access_token) || !Option.exists(body.token_type, (type) => type.toLowerCase() === "bearer")) {
    return { status: "refused", reason: "GitHub returned no bearer token. Start again." };
  }
  const accessToken = body.access_token.value;
  const granted = scopeNamesOf(Option.getOrElse(body.scope, () => ""));
  if (!scopesMatch(granted, GITHUB_SCOPES)) {
    await revokeGitHubToken(accessToken);
    return {
      status: "refused",
      reason: `GitHub granted scopes "${granted.join(" ")}" instead of "${GITHUB_SCOPES.join(" ")}". Start again.`,
    };
  }
  let userResponse: Response;
  try {
    userResponse = await fetch(`${githubApiBase()}/user`, {
      method: "GET",
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
      headers: { ...GITHUB_HEADERS, authorization: `Bearer ${accessToken}` },
    });
  } catch {
    await revokeGitHubToken(accessToken);
    return { status: "refused", reason: "Could not read your GitHub account." };
  }
  if (!userResponse.ok) {
    await revokeGitHubToken(accessToken);
    return { status: "refused", reason: "GitHub refused to identify the authorized account." };
  }
  const maybeUser = Schema.decodeUnknownOption(GitHubUser)(await userResponse.text());
  if (Option.isNone(maybeUser)) {
    await revokeGitHubToken(accessToken);
    return { status: "refused", reason: "GitHub returned an invalid user profile." };
  }
  const user = maybeUser.value;
  const blob = encodeStoredGitHubToken({
    accessToken,
    refreshToken: body.refresh_token,
    scopes: [...GITHUB_SCOPES],
  });
  const maybeTokenExpiresAt = Option.map(body.expires_in, (seconds) => askedAt + seconds * 1000);
  return {
    status: "connected",
    blob,
    account: { id: String(user.id), name: user.login },
    maybeTokenExpiresAt,
    refreshable: Option.isSome(body.refresh_token),
  };
}

export function accessTokenOfBlob(blob: string): Option.Option<string> {
  return pipe(
    decodeStoredGitHubToken(blob),
    Option.map((stored) => stored.accessToken),
    Option.filter(Str.isNonEmpty),
  );
}

function toPendingRepository(repo: GitHubRepo): PendingRepository {
  const visibility: "public" | "private" =
    Option.contains(repo.visibility, "public") || (Option.isNone(repo.visibility) && Option.contains(repo.private, false)) ? "public" : "private";
  const ownerType: "user" | "organization" = Option.exists(repo.owner.type, (kind) => kind.toLowerCase() === "organization") ? "organization" : "user";
  const archived = Option.getOrElse(repo.archived, () => false);
  const push = Option.getOrElse(
    Option.flatMap(repo.permissions, (perms) => perms.push),
    () => false,
  );
  return {
    owner: repo.owner.login,
    name: repo.name,
    fullName: repo.full_name,
    immutableId: String(repo.id),
    ownerImmutableId: String(repo.owner.id),
    ownerType,
    visibility,
    defaultBranch: repo.default_branch,
    url: repo.html_url,
    canPush: !archived && push,
  };
}

/** Reads a paginated GitHub REST list endpoint, capped at `maxPages` to stay bounded inside one action. */
async function readGitHubPages<T>(input: {
  readonly token: string;
  readonly path: string;
  readonly query: Readonly<Record<string, string>>;
  readonly schema: Schema.Decoder<ReadonlyArray<T>>;
  readonly maxPages: number;
  readonly ignoreNotFound: boolean;
}): Promise<{ readonly status: "ok"; readonly items: ReadonlyArray<T> } | { readonly status: "failed"; readonly reason: string }> {
  const items: Array<T> = [];
  for (let page = 1; page <= input.maxPages; page += 1) {
    const url = new URL(`${githubApiBase()}${input.path}`);
    for (const [key, value] of Object.entries(input.query)) url.searchParams.set(key, value);
    url.searchParams.set("per_page", "100");
    url.searchParams.set("page", String(page));
    let response: Response;
    try {
      response = await fetch(url.href, {
        method: "GET",
        redirect: "error",
        signal: AbortSignal.timeout(15_000),
        headers: { ...GITHUB_HEADERS, authorization: `Bearer ${input.token}` },
      });
    } catch {
      return { status: "failed", reason: "Could not reach GitHub to list repositories." };
    }
    if (input.ignoreNotFound === true && (response.status === 404 || response.status === 403)) {
      return { status: "ok", items };
    }
    if (!response.ok) return { status: "failed", reason: `GitHub answered ${response.status} while listing repositories.` };
    const maybePage = Schema.decodeUnknownOption(input.schema)(await response.text());
    if (Option.isNone(maybePage)) return { status: "failed", reason: "GitHub returned an unreadable repository list." };
    items.push(...maybePage.value);
    if (maybePage.value.length < 100) break;
  }
  return { status: "ok", items };
}

/**
 * Lists GitHub repositories accessible to a pending GitHub connection.
 * Supports BOTH personal accounts (via `/user/repos?affiliation=owner`) AND GitHub organizations (via `/user/orgs`
 * and `/orgs/{org}/repos`), never failing with 404 on personal accounts.
 */
export async function listGitHubRepositories(input: {
  readonly accessToken: string;
  readonly accountLogin: string;
  readonly maybeOwnerFilter: Option.Option<string>;
}): Promise<{ readonly status: "ok"; readonly repositories: ReadonlyArray<PendingRepository> } | { readonly status: "refused"; readonly reason: string }> {
  const { accessToken, accountLogin, maybeOwnerFilter } = input;
  const byId = new Map<string, PendingRepository>();
  const record = (repos: ReadonlyArray<GitHubRepo>) => {
    for (const repo of repos) {
      const normalized = toPendingRepository(repo);
      if (!byId.has(normalized.immutableId)) byId.set(normalized.immutableId, normalized);
    }
  };

  if (Option.isSome(maybeOwnerFilter)) {
    const requestedOwner = maybeOwnerFilter.value.trim();
    if (requestedOwner.toLowerCase() === accountLogin.toLowerCase()) {
      const personal = await readGitHubPages({
        token: accessToken,
        path: "/user/repos",
        query: { affiliation: "owner", sort: "updated" },
        schema: GitHubReposJson,
        maxPages: 5,
        ignoreNotFound: false,
      });
      if (personal.status === "failed") return { status: "refused", reason: personal.reason };
      record(personal.items);
    } else {
      const orgRepos = await readGitHubPages({
        token: accessToken,
        path: `/orgs/${encodeURIComponent(requestedOwner)}/repos`,
        query: { sort: "updated" },
        schema: GitHubReposJson,
        maxPages: 5,
        ignoreNotFound: true,
      });
      if (orgRepos.status === "failed") return { status: "refused", reason: orgRepos.reason };
      record(orgRepos.items);
    }
  } else {
    const personal = await readGitHubPages({
      token: accessToken,
      path: "/user/repos",
      query: { affiliation: "owner", sort: "updated" },
      schema: GitHubReposJson,
      maxPages: 5,
      ignoreNotFound: false,
    });
    if (personal.status === "failed") return { status: "refused", reason: personal.reason };
    record(personal.items);

    const orgs = await readGitHubPages({
      token: accessToken,
      path: "/user/orgs",
      query: {},
      schema: GitHubOrgs,
      maxPages: 3,
      ignoreNotFound: true,
    });
    if (orgs.status === "ok") {
      for (const org of orgs.items) {
        const orgRepos = await readGitHubPages({
          token: accessToken,
          path: `/orgs/${encodeURIComponent(org.login)}/repos`,
          query: { sort: "updated" },
          schema: GitHubReposJson,
          maxPages: 3,
          ignoreNotFound: true,
        });
        if (orgRepos.status === "ok") record(orgRepos.items);
      }
    }
  }

  const repositories = [...byId.values()].sort((left, right) => left.fullName.localeCompare(right.fullName));
  return { status: "ok", repositories };
}

export type RepositoryPreflightOutcome =
  { readonly status: "ready"; readonly defaultBranch: string; readonly alreadyInitialized: boolean } | { readonly status: "refused"; readonly reason: string };

/**
 * Verifies the connected GitHub account has push access to `repository` (checking immutable repository and owner IDs)
 * and confirms the default branch does not already hold a conflicting `package.json`.
 */
export async function preflightGitHubRepository(input: {
  readonly accessToken: string;
  readonly organizationName: string;
  readonly repository: DeployingRepository;
}): Promise<RepositoryPreflightOutcome> {
  const { accessToken, organizationName, repository } = input;
  const repoPath = `/repos/${encodeURIComponent(repository.owner)}/${encodeURIComponent(repository.name)}`;
  let repoResponse: Response;
  try {
    repoResponse = await fetch(`${githubApiBase()}${repoPath}`, {
      method: "GET",
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
      headers: { ...GITHUB_HEADERS, authorization: `Bearer ${accessToken}` },
    });
  } catch {
    return { status: "refused", reason: `Could not reach GitHub to verify ${repository.owner}/${repository.name}.` };
  }
  if (repoResponse.status === 404 || repoResponse.status === 403) {
    return { status: "refused", reason: `The connected GitHub account cannot access ${repository.owner}/${repository.name}.` };
  }
  if (!repoResponse.ok) {
    return { status: "refused", reason: `GitHub answered ${repoResponse.status} while verifying ${repository.owner}/${repository.name}.` };
  }
  const maybeRepo = Schema.decodeUnknownOption(GitHubRepoJson)(await repoResponse.text());
  if (Option.isNone(maybeRepo)) {
    return { status: "refused", reason: `GitHub returned an unreadable repository response for ${repository.owner}/${repository.name}.` };
  }
  const found = maybeRepo.value;
  if (
    String(found.id) !== repository.immutableId ||
    String(found.owner.id) !== repository.ownerImmutableId ||
    found.full_name.toLowerCase() !== `${repository.owner}/${repository.name}`.toLowerCase()
  ) {
    return { status: "refused", reason: `${repository.owner}/${repository.name} does not match the expected GitHub repository identity.` };
  }
  if (Option.contains(found.archived, true)) {
    return { status: "refused", reason: `${repository.owner}/${repository.name} is archived and cannot be initialized.` };
  }
  const canPush = Option.getOrElse(
    Option.flatMap(found.permissions, (perms) => perms.push),
    () => false,
  );
  if (!canPush) {
    return { status: "refused", reason: `The connected GitHub account does not have push access to ${repository.owner}/${repository.name}.` };
  }

  const defaultBranch = found.default_branch;
  let packageResponse: Response;
  try {
    packageResponse = await fetch(`${githubApiBase()}${repoPath}/contents/package.json?ref=${encodeURIComponent(defaultBranch)}`, {
      method: "GET",
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
      headers: { ...GITHUB_HEADERS, authorization: `Bearer ${accessToken}` },
    });
  } catch {
    return { status: "refused", reason: `Could not inspect ${repository.owner}/${repository.name} for an existing package.json.` };
  }
  if (packageResponse.status === 404) {
    return { status: "ready", defaultBranch, alreadyInitialized: false };
  }
  if (!packageResponse.ok) {
    return { status: "refused", reason: `GitHub answered ${packageResponse.status} while checking ${repository.owner}/${repository.name}/package.json.` };
  }
  const maybeContent = Schema.decodeUnknownOption(GitHubContentFile)(await packageResponse.text());
  if (Option.isNone(maybeContent) || maybeContent.value.type !== "file") {
    return { status: "refused", reason: `${repository.owner}/${repository.name} already has a conflicting package.json.` };
  }
  const maybeDecodedText = pipe(
    maybeContent.value.content,
    Option.filter(() => Option.contains(maybeContent.value.encoding, "base64")),
    Option.flatMap((raw) =>
      Result.isSuccess(Result.try(() => new TextDecoder().decode(fromBase64(raw.replaceAll(/\s+/g, "")))))
        ? Option.some(new TextDecoder().decode(fromBase64(raw.replaceAll(/\s+/g, ""))))
        : Option.none(),
    ),
  );
  const maybeManifest = Option.flatMap(maybeDecodedText, Schema.decodeUnknownOption(PackageManifestOrg));
  const maybeConfiguredOrg = Option.flatMap(
    Option.flatMap(maybeManifest, (manifest) => manifest.jive),
    (jive) => Option.flatMap(jive.organization, (org) => org.name),
  );
  if (Option.contains(maybeConfiguredOrg, organizationName)) {
    return { status: "ready", defaultBranch, alreadyInitialized: true };
  }
  return {
    status: "refused",
    reason: `${repository.owner}/${repository.name} already has a conflicting package.json. Choose an empty repository or one configured for ${organizationName}.`,
  };
}

export type StarterCommitOutcome =
  | { readonly status: "committed"; readonly commitSha: string }
  | { readonly status: "alreadyInitialized" }
  | { readonly status: "refused"; readonly reason: string };

/**
 * Commits the starter `jive-abstract-organization` package files to `repository`'s `defaultBranch`.
 * Supports both repositories with existing commits (via Git Data API single commit) and completely empty repositories
 * (bootstrapping the initial commit via Contents API before adding the full starter tree).
 */
export async function commitStarterOrganizationToGitHub(input: {
  readonly accessToken: string;
  readonly organizationName: string;
  readonly repository: DeployingRepository;
  readonly defaultBranch: string;
  readonly gitHost: StarterGitHostConnector;
}): Promise<StarterCommitOutcome> {
  const { accessToken, organizationName, repository, defaultBranch, gitHost } = input;
  const files = starterOrganizationFiles({ organizationName, gitHost });
  const repoPath = `/repos/${encodeURIComponent(repository.owner)}/${encodeURIComponent(repository.name)}`;
  const authHeaders = { ...GITHUB_HEADERS, authorization: `Bearer ${accessToken}`, "content-type": "application/json" };

  let refResponse: Response;
  try {
    refResponse = await fetch(`${githubApiBase()}${repoPath}/git/ref/heads/${encodeURIComponent(defaultBranch)}`, {
      method: "GET",
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
      headers: { ...GITHUB_HEADERS, authorization: `Bearer ${accessToken}` },
    });
  } catch {
    return { status: "refused", reason: `Could not reach GitHub to read ${repository.owner}/${repository.name}@${defaultBranch}.` };
  }

  let headSha: string;
  if (refResponse.status === 404 || refResponse.status === 409) {
    // Empty repository with no commits yet: create the initial commit on the default branch via Contents API.
    const maybeReadme = Arr.findFirst(files, (file) => file.path === "README.md");
    if (Option.isNone(maybeReadme)) return { status: "refused", reason: "Starter template has no README.md." };
    let initResponse: Response;
    try {
      initResponse = await fetch(`${githubApiBase()}${repoPath}/contents/README.md`, {
        method: "PUT",
        redirect: "error",
        signal: AbortSignal.timeout(15_000),
        headers: authHeaders,
        body: JSON.stringify({
          message: `Initialize ${organizationName} repository`,
          content: toBase64(new TextEncoder().encode(maybeReadme.value.content)),
          branch: defaultBranch,
        }),
      });
    } catch {
      return { status: "refused", reason: `Could not initialize empty repository ${repository.owner}/${repository.name}.` };
    }
    if (!initResponse.ok) {
      return { status: "refused", reason: `GitHub answered ${initResponse.status} while initializing ${repository.owner}/${repository.name}.` };
    }
    const maybeInit = Schema.decodeUnknownOption(GitHubPutContentResult)(await initResponse.text());
    if (Option.isNone(maybeInit)) return { status: "refused", reason: "GitHub returned an unreadable initial commit response." };
    headSha = maybeInit.value.commit.sha;
  } else if (refResponse.ok) {
    const maybeRef = Schema.decodeUnknownOption(GitHubRef)(await refResponse.text());
    if (Option.isNone(maybeRef)) return { status: "refused", reason: "GitHub returned an unreadable branch reference." };
    headSha = maybeRef.value.object.sha;
  } else {
    return { status: "refused", reason: `GitHub answered ${refResponse.status} while reading ${repository.owner}/${repository.name}@${defaultBranch}.` };
  }

  // Read the head commit to obtain its base_tree SHA so existing non-conflicting files (e.g. LICENSE) are preserved.
  let commitResponse: Response;
  try {
    commitResponse = await fetch(`${githubApiBase()}${repoPath}/git/commits/${encodeURIComponent(headSha)}`, {
      method: "GET",
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
      headers: { ...GITHUB_HEADERS, authorization: `Bearer ${accessToken}` },
    });
  } catch {
    return { status: "refused", reason: "Could not read the repository's base commit." };
  }
  if (!commitResponse.ok) return { status: "refused", reason: `GitHub answered ${commitResponse.status} while reading the base commit.` };
  const maybeBaseCommit = Schema.decodeUnknownOption(GitHubCommit)(await commitResponse.text());
  if (Option.isNone(maybeBaseCommit)) return { status: "refused", reason: "GitHub returned an unreadable base commit." };

  let treeResponse: Response;
  try {
    treeResponse = await fetch(`${githubApiBase()}${repoPath}/git/trees`, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
      headers: authHeaders,
      body: JSON.stringify({
        base_tree: maybeBaseCommit.value.tree.sha,
        tree: files.map((file) => ({ path: file.path, mode: "100644", type: "blob", content: file.content })),
      }),
    });
  } catch {
    return { status: "refused", reason: "Could not create the starter organization tree on GitHub." };
  }
  if (!treeResponse.ok) return { status: "refused", reason: `GitHub answered ${treeResponse.status} while creating the starter tree.` };
  const maybeTree = Schema.decodeUnknownOption(GitHubCreatedTree)(await treeResponse.text());
  if (Option.isNone(maybeTree)) return { status: "refused", reason: "GitHub returned an unreadable tree response." };

  let newCommitResponse: Response;
  try {
    newCommitResponse = await fetch(`${githubApiBase()}${repoPath}/git/commits`, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
      headers: authHeaders,
      body: JSON.stringify({
        message: `Initialize Jive organization ${organizationName}`,
        tree: maybeTree.value.sha,
        parents: [headSha],
      }),
    });
  } catch {
    return { status: "refused", reason: "Could not create the starter organization commit on GitHub." };
  }
  if (!newCommitResponse.ok) return { status: "refused", reason: `GitHub answered ${newCommitResponse.status} while creating the starter commit.` };
  const maybeCreatedCommit = Schema.decodeUnknownOption(GitHubCreatedCommit)(await newCommitResponse.text());
  if (Option.isNone(maybeCreatedCommit)) return { status: "refused", reason: "GitHub returned an unreadable commit response." };

  let updateRefResponse: Response;
  try {
    updateRefResponse = await fetch(`${githubApiBase()}${repoPath}/git/refs/heads/${encodeURIComponent(defaultBranch)}`, {
      method: "PATCH",
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
      headers: authHeaders,
      body: JSON.stringify({ sha: maybeCreatedCommit.value.sha, force: false }),
    });
  } catch {
    return { status: "refused", reason: "Could not update the repository's default branch with the starter commit." };
  }
  if (updateRefResponse.status === 422 || updateRefResponse.status === 409) {
    return { status: "refused", reason: `${repository.owner}/${repository.name}@${defaultBranch} changed while initializing; retry organization creation.` };
  }
  if (!updateRefResponse.ok) {
    return { status: "refused", reason: `GitHub answered ${updateRefResponse.status} while updating ${repository.owner}/${repository.name}@${defaultBranch}.` };
  }
  return { status: "committed", commitSha: maybeCreatedCommit.value.sha };
}
