import { describe, expect, test } from "bun:test";
import { Effect, Option, Result } from "effect";
import type { Id } from "../convex/_generated/dataModel";
import { SHARED_PIPELINE_WORKFLOW_REF, authorizeSharedPipelineDeployJob } from "../convex/model/connectorPermissions";
import { connectorForVariable } from "../convex/model/connectors";
import { authorizePipelineCaller } from "../convex/model/pipelineCaller";
import { repositoryRegistrationOf } from "../convex/model/pipelineSessions";

/**
 * The rules that decide whether a pipeline job is handed a connector's credential (npm's token), from the claims of
 * its GitHub Actions ID token, run through the same three steps as production: sign-in reads and checks the claims
 * (`authorizePipelineCaller`), finds the job's repository and organization (`repositoryRegistrationOf`), and the
 * connector checks the job (`authorizeSharedPipelineDeployJob`, npm's rule).
 */

const JIVE_SH_OWNER_ID = "214628231";
const REGISTERED_ORGANIZATION = "organization-jive-sh" as Id<"organizations">;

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
  const presentClaims = Object.fromEntries(Object.entries(claims).filter((entry) => entry[1] !== undefined));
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
    expect(connectorForVariable("NPM_TOKEN")?.name).toBe("npm");
    expect(connectorForVariable("CLOUDFLARE_API_TOKEN")).toBeUndefined();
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
      claims: { repository: "someone-else/package", repository_owner_id: "999", workflow_ref: "someone-else/package/.github/workflows/pipeline.yml@refs/heads/main" },
      reason: "someone-else/package (id 1475063017) is not a code repository registered with Jive, and its owner someone-else (id 999) is not a GitHub account an organization registered with Jive",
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
      claims: { environment: undefined },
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
    const decision = npmDecision({ ...deployJob, ...claims });
    expect(decision.allowed).toBe(false);
    if (!decision.allowed) expect(decision.reason).toContain(reason);
  });

  test("a repository registered by hand signs in whatever its owner, and keeps its registration", () => {
    const caller = Effect.runSync(authorizePipelineCaller({ ...deployJob, repository_owner_id: "999" }));
    const registered = "repository-1" as Id<"codeRepositories">;
    expect(repositoryRegistrationOf({ caller, maybeRegisteredRepositoryId: Option.some(registered), maybeOwnerOrganizationId: Option.some(REGISTERED_ORGANIZATION) }))
      .toEqual({ _tag: "Registered", codeRepositoryId: registered });
    expect(repositoryRegistrationOf({ caller, maybeRegisteredRepositoryId: Option.none(), maybeOwnerOrganizationId: Option.some(REGISTERED_ORGANIZATION) }))
      .toEqual({ _tag: "JoinsOwnerOrganization", organizationId: REGISTERED_ORGANIZATION });
  });
});
