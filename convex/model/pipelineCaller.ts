import { Data, Effect, Option, Schema, SchemaIssue, pipe } from "effect";
import { GITHUB_ACTIONS_ISSUER } from "./githubActions";

/** The job may not sign in, with a reason its log shows. */
export class PipelineSignInRefused extends Data.TaggedError("PipelineSignInRefused")<{ readonly reason: string }> {}

/**
 * The events a deploy job may sign in from: a push, or a manual run. A pull request (a fork's included) and
 * `pull_request_target`, which runs the base branch's workflow on a pull request's behalf, never sign in.
 */
export type PipelineEvent = "push" | "workflow_dispatch";

/**
 * The job's own claims, kept on its session so each capability decides from them what the job may do: provisioning
 * needs a protected ref (`provision.ts`), a connector's credential needs the shared pipeline's deploy job on the
 * default branch (`connectorPermissions.ts`).
 */
export interface PipelineJob {
  /** The ref the job runs on, `refs/heads/main`. */
  readonly ref: string;
  /** Whether that branch or tag is protected on GitHub. */
  readonly refProtected: boolean;
  readonly eventName: PipelineEvent;
  /**
   * The workflow file the job's steps come from, at the ref it was called at:
   * `jive-sh/jive/.github/workflows/reusable-pipeline.yml@refs/heads/main` for a job of Jive's shared pipeline. Unlike
   * `workflow_ref`, which names the calling repository's own `pipeline.yml`, no one but jive-sh/jive's writers chooses
   * what it runs.
   */
  readonly jobWorkflowRef: string;
}

/**
 * The GitHub Actions job calling Jive, read from its verified ID token. Convex checked the signature, issuer and
 * audience before the function ran; this decides whether the job may sign in for a pipeline session.
 *
 * Which claims decide is §6 of jive-sh/jive's docs/jive_api_v1_design.md: "Direction set (Alex, 2026-10-26)", quoted
 * there, and "The checks his direction points to (my reading of it, to iterate on)", the list this file's checks come
 * from, `ref_protected` among them.
 */
export interface PipelineCaller {
  /** GitHub's immutable ids, which is how a registered code repository is found; names can be recycled. */
  readonly repositoryId: string;
  readonly repositoryOwnerId: string;
  /** The repository's current owner and name, which npm's trusted publisher names. */
  readonly repository: { readonly owner: string; readonly name: string };
  /** The GitHub Actions environment the job runs in, which its trusted publisher is registered for. */
  readonly environment: string;
  /** The calling workflow's file name, e.g. "pipeline.yml" (`workflow_ref` names the caller of a reusable workflow). */
  readonly workflowFile: string;
  readonly job: PipelineJob;
}

/** A job as its claims show it, before anything asks for an environment, which only a deploy job has. */
export interface PipelineIdentity extends Omit<PipelineCaller, "environment"> {
  readonly maybeEnvironment: Option.Option<string>;
}

/** The only workflow file Jive signs in: npm matches the calling workflow, and every Jive package's is this. */
export const PIPELINE_WORKFLOW_FILE = "pipeline.yml";

/**
 * The claims read from the identity Convex hands a function: `issuer` is the token's `iss`, and "any additional
 * fields are custom claims" (https://docs.convex.dev/api/interfaces/server.UserIdentity). GitHub's claims are
 * listed at https://docs.github.com/en/actions/reference/security/oidc#custom-claims-provided-by-github.
 */
const GithubActionsClaims = Schema.Struct({
  issuer: Schema.Literal(GITHUB_ACTIONS_ISSUER),
  repository_id: Schema.String,
  repository_owner_id: Schema.String,
  repository: Schema.String,
  workflow_ref: Schema.String,
  job_workflow_ref: Schema.String,
  ref: Schema.String,
  event_name: Schema.String,
  runner_environment: Schema.String,
  // GitHub's documented example writes it as the string "true"; a JSON boolean is accepted too.
  ref_protected: Schema.Union([Schema.Literal("true"), Schema.Literal("false"), Schema.Boolean]),
  environment: Schema.optionalKey(Schema.String),
});

const formatIssue = SchemaIssue.makeFormatterDefault();

/** `owner/repo/.github/workflows/pipeline.yml@refs/heads/main` → `pipeline.yml`. */
function workflowFileOf(workflowRef: string): Option.Option<string> {
  const match = workflowRef.match(/^[^/]+\/[^/]+\/\.github\/workflows\/([^@/]+)@/);
  return match === null ? Option.none() : Option.some(match[1]!);
}

/**
 * Decodes the caller's identity and refuses a job that may not sign in: `authorizePipelineIdentity`'s refusals, and a
 * job with no environment.
 */
export function authorizePipelineCaller(identity: unknown): Effect.Effect<PipelineCaller, PipelineSignInRefused> {
  return Effect.gen(function* () {
    const { maybeEnvironment, ...job } = yield* authorizePipelineIdentity(identity);
    if (Option.isNone(maybeEnvironment)) {
      return yield* new PipelineSignInRefused({ reason: "the job runs in no GitHub Actions environment; a deploy job names the environment it publishes to" });
    }
    return { ...job, environment: maybeEnvironment.value };
  });
}

/**
 * Decodes the caller's identity and refuses a job Jive answers nothing: one from a pull request or anything but a push or a manual run, from a workflow other than `pipeline.yml`, or on a self-hosted
 * runner (npm refuses those trusted publishes anyway). Whether its ref is protected is recorded, not checked: each
 * capability decides that for itself. Every reason names what to change; none repeats the token.
 */
export function authorizePipelineIdentity(identity: unknown): Effect.Effect<PipelineIdentity, PipelineSignInRefused> {
  return Effect.gen(function* () {
    const claims = yield* pipe(
      Schema.decodeUnknownEffect(GithubActionsClaims)(identity),
      Effect.mapError((e) => new PipelineSignInRefused({
        reason: `the caller is not a GitHub Actions job Jive can identify: ${formatIssue(e.issue)}`,
      })),
    );
    const [owner, name, ...rest] = claims.repository.split("/");
    if (!owner || !name || rest.length > 0) {
      return yield* new PipelineSignInRefused({ reason: `the token's repository claim "${claims.repository}" is not owner/name` });
    }
    const maybeWorkflowFile = workflowFileOf(claims.workflow_ref);
    if (Option.isNone(maybeWorkflowFile) || maybeWorkflowFile.value !== PIPELINE_WORKFLOW_FILE) {
      return yield* new PipelineSignInRefused({
        reason: `only .github/workflows/${PIPELINE_WORKFLOW_FILE} may sign in; this job runs ${claims.workflow_ref}`,
      });
    }
    const eventName = claims.event_name;
    if (eventName !== "push" && eventName !== "workflow_dispatch") {
      return yield* new PipelineSignInRefused({ reason: `a ${eventName} run may not sign in; only push and workflow_dispatch may` });
    }
    if (claims.runner_environment !== "github-hosted") {
      return yield* new PipelineSignInRefused({ reason: "the job runs on a self-hosted runner, which npm's trusted publishing refuses" });
    }
    return {
      repositoryId: claims.repository_id,
      repositoryOwnerId: claims.repository_owner_id,
      repository: { owner, name },
      maybeEnvironment: Option.fromUndefinedOr(claims.environment),
      workflowFile: maybeWorkflowFile.value,
      job: {
        ref: claims.ref,
        refProtected: claims.ref_protected === true || claims.ref_protected === "true",
        eventName,
        jobWorkflowRef: claims.job_workflow_ref,
      },
    };
  });
}
