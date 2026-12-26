import { Data, Effect, Option, Record, Schema, SchemaIssue, pipe } from "effect";
import { pipelineIdentityIssuedBy } from "./pipelineIdentity";

/** The job may not sign in, with a reason its log shows. */
export class PipelineSignInRefused extends Data.TaggedError("PipelineSignInRefused")<{ readonly reason: string }> {}

/**
 * The events a deploy job may sign in from: a push, or a manual run. A pull request (a fork's included) and
 * `pull_request_target`, which runs the base branch's workflow on a pull request's behalf, never sign in.
 */
export type PipelineEvent = "push" | "workflow_dispatch";

/**
 * The events a narrow shared-pipeline CI job may run from: a push, a manual run, or a same-repo pull request
 * (GitHub omits `id-token: write` for fork pull requests). `pull_request_target` and `schedule` are refused.
 */
export type PipelineCiEvent = PipelineEvent | "pull_request";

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
 * A narrow shared-pipeline CI job's claims, distinct from deploy-only `PipelineJob`. Used only for read-only
 * organization deployment URL lookup (`organizationBuildPlan:authenticatedUrl`), never for sessions or credentials.
 */
export interface PipelineCiJob {
  readonly ref: string;
  readonly refProtected: boolean;
  readonly eventName: PipelineCiEvent;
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

/** A narrow shared-pipeline CI job's identity, used only for read-only organization URL lookup. */
export interface PipelineCiIdentity extends Omit<PipelineIdentity, "job"> {
  readonly job: PipelineCiJob;
}

/** The only workflow file Jive signs in: npm matches the calling workflow, and every Jive package's is this. */
export const PIPELINE_WORKFLOW_FILE = "pipeline.yml";

/**
 * The claims Jive checks, by what they mean. The identity Convex hands a function has the token's `iss` as `issuer`,
 * and "any additional fields are custom claims" (https://docs.convex.dev/api/interfaces/server.UserIdentity); which
 * custom claim holds each meaning is the git host connector's `pipelineIdentity` (`pipelineIdentity.ts`), found by the
 * issuer, never named here.
 */
const PipelineClaims = Schema.Struct({
  repositoryId: Schema.String,
  repositoryOwnerId: Schema.String,
  repository: Schema.String,
  workflowRef: Schema.String,
  jobWorkflowRef: Schema.String,
  ref: Schema.String,
  eventName: Schema.String,
  runnerEnvironment: Schema.String,
  // GitHub's documented example writes it as the string "true"; a JSON boolean is accepted too.
  refProtected: Schema.Union([Schema.Literal("true"), Schema.Literal("false"), Schema.Boolean]),
  environment: Schema.OptionFromOptionalKey(Schema.String),
});

const RepositoryClaim = Schema.Tuple([Schema.NonEmptyString, Schema.NonEmptyString]);

const IdentityRecord = Schema.Record(Schema.String, Schema.Unknown);

/** The identity's claims by meaning, read under the names its issuer's connector declares, or why there are none. */
const claimsOf = (identity: unknown) =>
  Effect.gen(function* () {
    const fields = yield* pipe(
      Schema.decodeUnknownEffect(IdentityRecord)(identity),
      Effect.mapError(() => new PipelineSignInRefused({ reason: "the caller is not a pipeline job Jive can identify" })),
    );
    const { claims: names } = yield* Option.match(Option.flatMap(Record.get(fields, "issuer"), pipelineIdentityIssuedBy), {
      onNone: () => Effect.fail(new PipelineSignInRefused({ reason: "the caller's token comes from no git host connector Jive installs" })),
      onSome: Effect.succeed,
    });
    const byMeaning = Record.getSomes(Record.map(names, (name) => Record.get(fields, name)));
    return yield* pipe(
      Schema.decodeUnknownEffect(PipelineClaims)(byMeaning),
      Effect.mapError((e) => new PipelineSignInRefused({ reason: `the caller is not a pipeline job Jive can identify: ${formatIssue(e.issue)}` })),
    );
  });

const formatIssue = SchemaIssue.makeFormatterDefault();

/** `owner/repo/.github/workflows/pipeline.yml@refs/heads/main` → `pipeline.yml`. */
function workflowFileOf(workflowRef: string): Option.Option<string> {
  const maybeMatch = Option.fromNullOr(workflowRef.match(/^[^/]+\/[^/]+\/\.github\/workflows\/([^@/]+)@/));
  return Option.flatMapNullishOr(maybeMatch, (match) => match[1]);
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

function sharedPipelineIdentityOf(identity: unknown) {
  return Effect.gen(function* () {
    const claims = yield* claimsOf(identity);
    const [owner, name] = yield* pipe(
      Schema.decodeUnknownEffect(RepositoryClaim)(claims.repository.split("/")),
      Effect.mapError(() => new PipelineSignInRefused({ reason: `the token's repository claim "${claims.repository}" is not owner/name` })),
    );
    const maybeWorkflowFile = workflowFileOf(claims.workflowRef);
    if (Option.isNone(maybeWorkflowFile) || maybeWorkflowFile.value !== PIPELINE_WORKFLOW_FILE) {
      return yield* new PipelineSignInRefused({
        reason: `only .github/workflows/${PIPELINE_WORKFLOW_FILE} may sign in; this job runs ${claims.workflowRef}`,
      });
    }
    if (claims.runnerEnvironment !== "github-hosted") {
      return yield* new PipelineSignInRefused({ reason: "the job runs on a self-hosted runner, which npm's trusted publishing refuses" });
    }
    return {
      repositoryId: claims.repositoryId,
      repositoryOwnerId: claims.repositoryOwnerId,
      repository: { owner, name },
      maybeEnvironment: claims.environment,
      workflowFile: maybeWorkflowFile.value,
      ref: claims.ref,
      refProtected: claims.refProtected === true || claims.refProtected === "true",
      eventName: claims.eventName,
      jobWorkflowRef: claims.jobWorkflowRef,
    };
  });
}

/**
 * Decodes the caller's identity and refuses a job Jive answers nothing: one from a pull request or anything but a push or a manual run, from a workflow other than `pipeline.yml`, or on a self-hosted
 * runner (npm refuses those trusted publishes anyway). Whether its ref is protected is recorded, not checked: each
 * capability decides that for itself. Every reason names what to change; none repeats the token.
 */
export function authorizePipelineIdentity(identity: unknown): Effect.Effect<PipelineIdentity, PipelineSignInRefused> {
  return Effect.gen(function* () {
    const { ref, refProtected, eventName, jobWorkflowRef, ...caller } = yield* sharedPipelineIdentityOf(identity);
    if (eventName !== "push" && eventName !== "workflow_dispatch") {
      return yield* new PipelineSignInRefused({ reason: `a ${eventName} run may not sign in; only push and workflow_dispatch may` });
    }
    return { ...caller, job: { ref, refProtected, eventName, jobWorkflowRef } };
  });
}

/**
 * Decodes the caller's identity for a narrow shared-pipeline CI job (including same-repo `pull_request` runs),
 * refusing `pull_request_target`, `schedule`, non-`pipeline.yml` workflows, and self-hosted runners. Used only for
 * read-only organization deployment URL lookup (`organizationBuildPlan:authenticatedUrl`), never for pipeline sign-in.
 */
export function authorizePipelineCiIdentity(identity: unknown): Effect.Effect<PipelineCiIdentity, PipelineSignInRefused> {
  return Effect.gen(function* () {
    const { ref, refProtected, eventName, jobWorkflowRef, ...caller } = yield* sharedPipelineIdentityOf(identity);
    if (eventName !== "push" && eventName !== "workflow_dispatch" && eventName !== "pull_request") {
      return yield* new PipelineSignInRefused({ reason: `a ${eventName} run may not call; only push, workflow_dispatch and pull_request may` });
    }
    return { ...caller, job: { ref, refProtected, eventName, jobWorkflowRef } };
  });
}
