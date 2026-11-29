import { describe, expect, test } from "bun:test";
import { Effect, Option, Result } from "effect";
import { createPublicKey, generateKeyPairSync, verify } from "node:crypto";
import type { Id } from "../convex/_generated/dataModel";
import { SHARED_PIPELINE_WORKFLOW_REF } from "../convex/model/connectorPermissions";
import { connectorForVariable } from "../convex/model/connectors";
import { GITHUB_APP_PERMISSIONS, githubAppJwt, githubAppManifest, pkcs8FromGithubPem } from "../convex/model/githubApp";
import { authorizeGithubReader, githubConnector, PAGES_DEPLOY_PERMISSIONS, READ_CHECKS_PERMISSIONS } from "../convex/model/githubConnector";
import { authorizePipelineCaller } from "../convex/model/pipelineCaller";
import { repositoryRegistrationOf } from "../convex/model/pipelineSessions";

/**
 * Jive's GitHub App and the GitHub connector, without a backend: the manifest asks for exactly the permissions the two
 * callers use, the key GitHub hands over (PKCS#1) becomes one Web Crypto signs the app's JWT with, and the rules that
 * decide who gets a token, run through the same steps as production.
 */

describe("the GitHub App's manifest", () => {
  const manifest = githubAppManifest({ siteUrl: "https://adventurous-viper-740.convex.site" });

  test("asks for contents write, pages read, checks read and actions read, nothing else, and no webhook", () => {
    expect(manifest.default_permissions).toEqual({ contents: "write", pages: "read", checks: "read", actions: "read" });
    expect(manifest.default_events).toEqual([]);
    expect(manifest.hook_attributes.active).toBe(false);
  });

  test("is public, so other GitHub organizations can install it, and sends the person back to Jive's server", () => {
    expect(manifest.public).toBe(true);
    expect(manifest.redirect_url).toBe("https://adventurous-viper-740.convex.site/github-app/created");
  });

  test("each caller's permissions are within the app's", () => {
    for (const permissions of [PAGES_DEPLOY_PERMISSIONS, READ_CHECKS_PERMISSIONS]) {
      for (const [name, access] of Object.entries(permissions)) {
        const granted = GITHUB_APP_PERMISSIONS[name as keyof typeof GITHUB_APP_PERMISSIONS];
        expect(granted === "write" || granted === access).toBe(true);
      }
    }
  });
});

describe("the GitHub App's key", () => {
  const pair = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs1", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });

  test("GitHub's PKCS#1 PEM becomes a PKCS#8 key that signs a JWT GitHub can verify: RS256, issued a minute back, expiring within 10 minutes, issued by the app", async () => {
    expect(pair.privateKey).toStartWith("-----BEGIN RSA PRIVATE KEY-----");
    const nowSeconds = 1_800_000_000;
    const jwt = await githubAppJwt({ appId: 4242, privateKeyPkcs8: pkcs8FromGithubPem(pair.privateKey), nowSeconds });
    const [header, payload, signature] = jwt.split(".");
    expect(verify("sha256", Buffer.from(`${header}.${payload}`), createPublicKey(pair.publicKey), Buffer.from(signature!, "base64url"))).toBe(true);
    expect(JSON.parse(Buffer.from(header!, "base64url").toString())).toEqual({ alg: "RS256", typ: "JWT" });
    const claims = JSON.parse(Buffer.from(payload!, "base64url").toString());
    expect(claims).toEqual({ iat: nowSeconds - 60, exp: nowSeconds + 540, iss: "4242" });
  });

  test("a PKCS#8 PEM passes through, and anything else is refused", () => {
    const pkcs8 = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } }).privateKey;
    expect(pkcs8FromGithubPem(pkcs8)).toBe(pkcs8.replace(/-----[A-Z ]+-----/g, "").replace(/\s+/g, ""));
    expect(() => pkcs8FromGithubPem("not a key")).toThrow("not a PEM RSA private key");
    expect(() => pkcs8FromGithubPem(pair.publicKey)).toThrow("not a PEM RSA private key");
  });
});

const JIVE_SH_OWNER_ID = "214628231";
const REGISTERED_ORGANIZATION = "organization-jive-sh" as Id<"organizations">;

/** The deploy job of jive-sh/docs' shared pipeline, pushed to main. */
const docsDeployJob = {
  issuer: "https://token.actions.githubusercontent.com",
  repository_id: "1088291012",
  repository_owner_id: JIVE_SH_OWNER_ID,
  repository: "jive-sh/docs",
  workflow_ref: "jive-sh/docs/.github/workflows/pipeline.yml@refs/heads/main",
  job_workflow_ref: SHARED_PIPELINE_WORKFLOW_REF,
  event_name: "push",
  ref: "refs/heads/main",
  ref_protected: "false",
  runner_environment: "github-hosted",
  environment: "Production",
};

type Decision = { readonly allowed: true; readonly repository: string } | { readonly allowed: false; readonly reason: string };

/** Whether GH_PAGES_DEPLOY_TOKEN goes to the job with these claims, and for which repository. */
function pagesTokenDecision(claims: Record<string, unknown>): Decision {
  const caller = Effect.runSync(Effect.result(authorizePipelineCaller(claims)));
  if (Result.isFailure(caller)) return { allowed: false, reason: caller.failure.reason };
  const registration = repositoryRegistrationOf({
    caller: caller.success,
    maybeRegisteredRepositoryId: Option.none(),
    maybeOwnerOrganizationId: caller.success.repositoryOwnerId === JIVE_SH_OWNER_ID ? Option.some(REGISTERED_ORGANIZATION) : Option.none(),
  });
  if (registration._tag === "Unregistered") return { allowed: false, reason: registration.reason };
  const session = { codeRepositoryId: "repository" as Id<"codeRepositories">, organizationId: REGISTERED_ORGANIZATION, ...caller.success };
  const allowed = Effect.runSync(Effect.result(githubConnector.authorize(session)));
  if (Result.isFailure(allowed)) return { allowed: false, reason: allowed.failure.reason };
  return { allowed: true, repository: `${session.repository.owner}/${session.repository.name}` };
}

describe("GH_PAGES_DEPLOY_TOKEN goes to a pipeline job", () => {
  test("the variable is the GitHub connector's", () => {
    expect(connectorForVariable("GH_PAGES_DEPLOY_TOKEN")?.name).toBe("github");
  });

  test("is allowed for jive-sh/docs' deploy job on main, for jive-sh/docs only", () => {
    expect(pagesTokenDecision(docsDeployJob)).toEqual({ allowed: true, repository: "jive-sh/docs" });
    expect(pagesTokenDecision({ ...docsDeployJob, event_name: "workflow_dispatch" })).toEqual({ allowed: true, repository: "jive-sh/docs" });
  });

  test("another repository's deploy job gets a token for its own repository, never jive-sh/docs: the job names no repository, its ID token does", () => {
    const other = { ...docsDeployJob, repository_id: "1", repository: "jive-sh/other", workflow_ref: "jive-sh/other/.github/workflows/pipeline.yml@refs/heads/main" };
    expect(pagesTokenDecision(other)).toEqual({ allowed: true, repository: "jive-sh/other" });
  });

  test.each([
    { name: "a fork's pull request", claims: { event_name: "pull_request", ref: "refs/pull/7/merge" }, reason: "a pull_request run may not sign in" },
    { name: "pull_request_target", claims: { event_name: "pull_request_target" }, reason: "a pull_request_target run may not sign in" },
    { name: "another branch", claims: { ref: "refs/heads/feature" }, reason: "only a job on the default branch, refs/heads/main, may hold it; this job runs on refs/heads/feature" },
    { name: "the repository's own workflow", claims: { job_workflow_ref: "jive-sh/docs/.github/workflows/pipeline.yml@refs/heads/main" }, reason: "only a job of Jive's shared pipeline" },
    { name: "the shared pipeline from another branch of jive-sh/jive", claims: { job_workflow_ref: "jive-sh/jive/.github/workflows/reusable-pipeline.yml@refs/heads/try" }, reason: "only a job of Jive's shared pipeline" },
    { name: "a build job, which runs in no environment", claims: { environment: undefined }, reason: "the job runs in no GitHub Actions environment" },
    { name: "a repository of an owner no organization is bound to", claims: { repository_owner_id: "1", repository: "someone/docs", workflow_ref: "someone/docs/.github/workflows/pipeline.yml@refs/heads/main" }, reason: "is not a code repository registered with Jive" },
  ])("is refused for $name", ({ claims, reason }) => {
    const merged = Object.fromEntries(Object.entries({ ...docsDeployJob, ...claims }).filter((entry) => entry[1] !== undefined));
    const decision = pagesTokenDecision(merged);
    expect(decision.allowed).toBe(false);
    if (!decision.allowed) expect(decision.reason).toContain(reason);
  });
});

describe("a read token goes to a worker's account", () => {
  const decide = (username: string, githubOwnerId: string) =>
    Effect.runSync(Effect.result(authorizeGithubReader({ username, githubOwnerId, githubOwnerLogin: "an owner" })));

  test("allowed for the account open-empires' decomp workers sign in as, on open-empires' repositories", () => {
    expect(Result.isSuccess(decide("fir-brick-lens", "262308468"))).toBe(true);
  });

  test("refused for any other account, and for that account on another GitHub organization's repositories", () => {
    const other = decide("someone-else", "262308468");
    expect(Result.isFailure(other) && other.failure.reason).toBe("the account someone-else may not read the checks of an owner's repositories through Jive");
    expect(Result.isFailure(decide("fir-brick-lens", JIVE_SH_OWNER_ID))).toBe(true);
  });
});
