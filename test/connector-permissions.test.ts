import { describe, expect, test } from "bun:test";
import { Array as Arr, Effect, Option, Result, Struct } from "effect";
import { SHARED_PIPELINE_WORKFLOW_REF, authorizeSharedPipelineCiJob, authorizeSharedPipelineDeployJob } from "../convex/model/connectorPermissions";
import { connectorProviding } from "../convex/model/connectors";
import { authorizePipelineCaller, authorizePipelineCiIdentity } from "../convex/model/pipelineCaller";
import { repositoryRegistrationOf } from "../convex/model/pipelineSessions";
import { idOf } from "./support/calls";

/**
 * The rules that decide whether a pipeline job is handed a connector's credential (npm's token), from the claims of
 * its GitHub Actions ID token, run through the same three steps as production: sign-in reads and checks the claims
 * (`authorizePipelineCaller`), finds the job's repository and organization (`repositoryRegistrationOf`), and the
 * connector checks the job (`authorizeSharedPipelineDeployJob`, npm's rule).
 */

const JIVE_SH_OWNER_ID = "214628231";
const REGISTERED_ORGANIZATION = idOf("organizations", "organization-jive-sh");

/** The deploy job of jive-sh/jive-abstract-organization's shared pipeline, pushed to main. */
const deployJob = {
  issuer: "https://token.actions.githubusercontent.com",
  subject: "repo:jive-sh/jive-abstract-organization:environment:latest",
  repository_id: "1475063017",
  repository_owner_id: JIVE_SH_OWNER_ID,
  repository: "jive-sh/jive-abstract-organization",
  workflow_ref: "jive-sh/jive-abstract-organization/.github/workflows/pipeline.yml@refs/heads/main",
  job_workflow_ref: SHARED_PIPELINE_WORKFLOW_REF,
  event_name: "push",
  ref: "refs/heads/main",
  ref_protected: "false",
  runner_environment: "github-hosted",
  environment: "latest",
};

type Decision = { readonly allowed: true } | { readonly allowed: false; readonly reason: string };

/** Whether npm's token goes to the job with these claims, when the GitHub account `organizationOwnerId` is bound to a registered organization. */
function npmDecision(claims: Record<string, unknown>, organizationOwnerId: string = JIVE_SH_OWNER_ID): Decision {
  const presentClaims = Object.fromEntries(Object.entries(claims).filter((entry) => Option.isSome(Arr.get(entry, 1))));
  const caller = Effect.runSync(Effect.result(authorizePipelineCaller(presentClaims)));
  if (Result.isFailure(caller)) return { allowed: false, reason: caller.failure.reason };
  const registration = repositoryRegistrationOf({
    caller: caller.success,
    maybeRegisteredRepositoryId: Option.none(),
    maybeOwnerOrganizationId: caller.success.repositoryOwnerId === organizationOwnerId ? Option.some(REGISTERED_ORGANIZATION) : Option.none(),
  });
  if (registration._tag === "Unregistered") return { allowed: false, reason: registration.reason };
  const allowed = Effect.runSync(Effect.result(authorizeSharedPipelineDeployJob(caller.success.job)));
  return Result.isFailure(allowed) ? { allowed: false, reason: allowed.failure.reason } : { allowed: true };
}

describe("npm's token goes to a pipeline job", () => {
  test("the variable NPM_TOKEN is npm's", () => {
    expect(Option.map(connectorProviding("NPM_TOKEN"), ({ name }) => name)).toEqual(Option.some("npm"));
    expect(connectorProviding("CLOUDFLARE_API_TOKEN")).toEqual(Option.none());
  });

  test.each([
    { name: "a push to main", claims: {} },
    { name: "a manual run on main", claims: { event_name: "workflow_dispatch" } },
    { name: "an unprotected main, which jive-sh's repositories have", claims: { ref_protected: "false" } },
  ])("is allowed for the shared pipeline's deploy job: $name", ({ claims }) => {
    expect(npmDecision({ ...deployJob, ...claims })).toEqual({ allowed: true });
  });

  test.each([
    {
      name: "a fork's pull request",
      claims: { event_name: "pull_request", ref: "refs/pull/7/merge" },
      reason: "a pull_request run may not sign in; only push and workflow_dispatch may",
    },
    {
      name: "pull_request_target, which runs the base branch's workflow for a pull request",
      claims: { event_name: "pull_request_target" },
      reason: "a pull_request_target run may not sign in",
    },
    {
      name: "a branch other than the default branch",
      claims: { ref: "refs/heads/feature" },
      reason: "only a job on the default branch, refs/heads/main, may hold it; this job runs on refs/heads/feature",
    },
    {
      name: "a tag",
      claims: { ref: "refs/tags/v1.0.0" },
      reason: "only a job on the default branch",
    },
    {
      name: "an organization not registered with Jive",
      claims: {
        repository: "someone-else/package",
        repository_owner_id: "999",
        workflow_ref: "someone-else/package/.github/workflows/pipeline.yml@refs/heads/main",
      },
      reason:
        "someone-else/package (id 1475063017) is not a code repository registered with Jive, and its owner someone-else (id 999) is not a GitHub account an organization registered with Jive",
    },
    {
      name: "a job of the repository's own workflow instead of the shared pipeline",
      claims: { job_workflow_ref: "jive-sh/jive-abstract-organization/.github/workflows/pipeline.yml@refs/heads/main" },
      reason: `only a job of Jive's shared pipeline, ${SHARED_PIPELINE_WORKFLOW_REF}, may hold it`,
    },
    {
      name: "the shared pipeline at a branch of jive-sh/jive other than main",
      claims: { job_workflow_ref: "jive-sh/jive/.github/workflows/reusable-pipeline.yml@refs/heads/try-something" },
      reason: "this job runs jive-sh/jive/.github/workflows/reusable-pipeline.yml@refs/heads/try-something",
    },
    {
      name: "a reusable workflow copied into another repository",
      claims: { job_workflow_ref: "someone-else/jive/.github/workflows/reusable-pipeline.yml@refs/heads/main" },
      reason: "only a job of Jive's shared pipeline",
    },
    {
      name: "the build job, which runs in no environment",
      claims: { environment: "" },
      reason: "the job runs in no GitHub Actions environment",
    },
    {
      name: "a caller workflow other than pipeline.yml",
      claims: { workflow_ref: "jive-sh/jive-abstract-organization/.github/workflows/release.yml@refs/heads/main" },
      reason: "only .github/workflows/pipeline.yml may sign in",
    },
    {
      name: "a self-hosted runner",
      claims: { runner_environment: "self-hosted" },
      reason: "self-hosted runner",
    },
  ])("is refused for $name", ({ claims, reason }) => {
    // An empty claim stands for one the job lacks.
    const decision = npmDecision(Object.fromEntries(Object.entries({ ...deployJob, ...claims }).filter(([, claim]) => claim !== "")));
    expect(decision.allowed).toBe(false);
    if (!decision.allowed) expect(decision.reason).toContain(reason);
  });

  test("a repository registered by hand signs in whatever its owner, and keeps its registration", () => {
    const caller = Effect.runSync(authorizePipelineCaller({ ...deployJob, repository_owner_id: "999" }));
    const registered = idOf("codeRepositories", "repository-1");
    expect(
      repositoryRegistrationOf({
        caller,
        maybeRegisteredRepositoryId: Option.some(registered),
        maybeOwnerOrganizationId: Option.some(REGISTERED_ORGANIZATION),
      }),
    ).toEqual({ _tag: "Registered", codeRepositoryId: registered });
    expect(
      repositoryRegistrationOf({ caller, maybeRegisteredRepositoryId: Option.none(), maybeOwnerOrganizationId: Option.some(REGISTERED_ORGANIZATION) }),
    ).toEqual({ _tag: "JoinsOwnerOrganization", organizationId: REGISTERED_ORGANIZATION });
  });
});

function ciUrlDecision(claims: Record<string, unknown>): Decision {
  const presentClaims = Object.fromEntries(Object.entries(claims).filter((entry) => Option.isSome(Arr.get(entry, 1))));
  const caller = Effect.runSync(Effect.result(authorizePipelineCiIdentity(presentClaims)));
  if (Result.isFailure(caller)) return { allowed: false, reason: caller.failure.reason };
  const allowed = Effect.runSync(Effect.result(authorizeSharedPipelineCiJob(caller.success.job)));
  return Result.isFailure(allowed) ? { allowed: false, reason: allowed.failure.reason } : { allowed: true };
}

describe("narrow shared-pipeline CI job gate (authenticatedUrl)", () => {
  const buildJob = Struct.omit(deployJob, ["environment"]);

  test.each([
    { name: "a push to main without an environment", claims: {} },
    {
      name: "a push to a non-main branch",
      claims: { ref: "refs/heads/feature/obs", workflow_ref: "jive-sh/jive-abstract-organization/.github/workflows/pipeline.yml@refs/heads/feature/obs" },
    },
    { name: "a manual run on a non-main branch", claims: { event_name: "workflow_dispatch", ref: "refs/heads/feature/obs" } },
    {
      name: "a same-repo pull_request on a merge ref",
      claims: {
        event_name: "pull_request",
        ref: "refs/pull/42/merge",
        workflow_ref: "jive-sh/jive-abstract-organization/.github/workflows/pipeline.yml@refs/pull/42/merge",
      },
    },
    { name: "a deploy job with an environment", claims: { environment: "latest" } },
  ])("is allowed for $name", ({ claims }) => {
    expect(ciUrlDecision({ ...buildJob, ...claims })).toEqual({ allowed: true });
  });

  test.each([
    { name: "pull_request on a non-PR ref", claims: { event_name: "pull_request", ref: "refs/heads/main" }, reason: "must run on a pull request merge ref" },
    {
      name: "pull_request on a non-merge PR ref",
      claims: { event_name: "pull_request", ref: "refs/pull/42/head" },
      reason: "must run on a pull request merge ref",
    },
    { name: "push on a PR merge ref", claims: { event_name: "push", ref: "refs/pull/42/merge" }, reason: "must run on a branch ref" },
    { name: "push on a tag", claims: { event_name: "push", ref: "refs/tags/v1.0.0" }, reason: "must run on a branch ref" },
    { name: "pull_request_target", claims: { event_name: "pull_request_target" }, reason: "a pull_request_target run may not call" },
    { name: "schedule", claims: { event_name: "schedule" }, reason: "a schedule run may not call" },
    {
      name: "untrusted shared-pipeline branch",
      claims: { job_workflow_ref: SHARED_PIPELINE_WORKFLOW_REF.replace("main", "other") },
      reason: `only a job of Jive's shared pipeline, ${SHARED_PIPELINE_WORKFLOW_REF}`,
    },
    {
      name: "a forked reusable workflow",
      claims: { job_workflow_ref: "someone-else/jive/.github/workflows/reusable-pipeline.yml@refs/heads/main" },
      reason: "only a job of Jive's shared pipeline",
    },
    {
      name: "a repository's own workflow",
      claims: { job_workflow_ref: "jive-sh/jive-abstract-organization/.github/workflows/pipeline.yml@refs/heads/main" },
      reason: "only a job of Jive's shared pipeline",
    },
    {
      name: "a caller workflow other than pipeline.yml",
      claims: {
        workflow_ref: "jive-sh/jive-abstract-organization/.github/workflows/other.yml@refs/pull/42/merge",
        event_name: "pull_request",
        ref: "refs/pull/42/merge",
      },
      reason: "only .github/workflows/pipeline.yml",
    },
    { name: "a self-hosted runner", claims: { runner_environment: "self-hosted" }, reason: "self-hosted runner" },
    { name: "a foreign token issuer", claims: { issuer: "https://foreign.example" }, reason: "comes from no git host connector" },
  ])("is refused for $name", ({ claims, reason }) => {
    const decision = ciUrlDecision({ ...buildJob, ...claims });
    expect(decision.allowed).toBe(false);
    if (!decision.allowed) expect(decision.reason).toContain(reason);
  });

  test("PR and non-main jobs admitted to authenticatedUrl are still refused deploy credentials even with an environment", () => {
    const prWithEnv = {
      ...deployJob,
      event_name: "pull_request",
      ref: "refs/pull/42/merge",
      workflow_ref: "jive-sh/jive-abstract-organization/.github/workflows/pipeline.yml@refs/pull/42/merge",
    };
    const featureWithEnv = {
      ...deployJob,
      ref: "refs/heads/feature/obs",
      workflow_ref: "jive-sh/jive-abstract-organization/.github/workflows/pipeline.yml@refs/heads/feature/obs",
    };
    expect(ciUrlDecision(prWithEnv)).toEqual({ allowed: true });
    expect(ciUrlDecision(featureWithEnv)).toEqual({ allowed: true });
    expect(npmDecision(prWithEnv).allowed).toBe(false);
    expect(npmDecision(featureWithEnv).allowed).toBe(false);
  });
});
