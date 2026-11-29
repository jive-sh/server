import { Data, Effect } from "effect";
import type { PipelineJob } from "./pipelineCaller";

/**
 * What a pipeline job may hold, decided by Jive from the job's verified claims, never by the asking repository. A
 * connector's credential (npm's token) goes only to a job these rules allow; `connectors.ts` says which rule each
 * connector uses.
 */

/** A connector's credential is refused to the job, with a reason its log shows. */
export class ConnectorCredentialRefused extends Data.TaggedError("ConnectorCredentialRefused")<{ readonly reason: string }> {}

/** Jive's shared pipeline: the reusable workflow every Jive package's `pipeline.yml` calls. */
export const SHARED_PIPELINE_WORKFLOW = "jive-sh/jive/.github/workflows/reusable-pipeline.yml";

/**
 * The default branch, by Jive's convention: every Jive package deploys from `main` (`jive.cicd.deploy.branches`), and
 * the ID token names no default branch, so a repository whose default branch is another is refused, never guessed.
 */
export const DEFAULT_BRANCH_REF = "refs/heads/main";

/** The shared pipeline as it is released: its `main`, which every caller names. */
export const SHARED_PIPELINE_WORKFLOW_REF = `${SHARED_PIPELINE_WORKFLOW}@${DEFAULT_BRANCH_REF}`;

/**
 * Allows only a deploy job of the shared pipeline, released from jive-sh/jive's `main`, running on the repository's
 * default branch after a push or a manual run. Sign-in already holds the job to a deploy environment, `pipeline.yml`,
 * a GitHub-hosted runner and a repository of a registered organization (`pipelineCaller.ts`, `pipelineSessions.ts`).
 *
 * The job's steps then come only from the shared pipeline, whose deploy job is the one that publishes: a repository's
 * own workflow, a step a pull request adds, or the shared pipeline at a branch someone pushed to jive-sh/jive gets
 * nothing. What the deploy job runs is still the package's own `jive:cicd:deploy` hook, so a writer of the repository
 * can still read the credential; these rules keep it from every other job.
 */
export function authorizeSharedPipelineDeployJob(job: PipelineJob): Effect.Effect<void, ConnectorCredentialRefused> {
  if (job.jobWorkflowRef !== SHARED_PIPELINE_WORKFLOW_REF) {
    return Effect.fail(new ConnectorCredentialRefused({
      reason: `only a job of Jive's shared pipeline, ${SHARED_PIPELINE_WORKFLOW_REF}, may hold it; this job runs ${job.jobWorkflowRef}`,
    }));
  }
  if (job.ref !== DEFAULT_BRANCH_REF) {
    return Effect.fail(new ConnectorCredentialRefused({ reason: `only a job on the default branch, ${DEFAULT_BRANCH_REF}, may hold it; this job runs on ${job.ref}` }));
  }
  if (job.eventName !== "push" && job.eventName !== "workflow_dispatch") {
    return Effect.fail(new ConnectorCredentialRefused({ reason: `a ${job.eventName} run may not hold it; only push and workflow_dispatch may` }));
  }
  return Effect.void;
}
