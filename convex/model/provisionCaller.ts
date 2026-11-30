import { Data, Option } from "effect";
import type { Id } from "../_generated/dataModel";
import { PIPELINE_WORKFLOW_FILE, type PipelineJob } from "./pipelineCaller";
import type { PipelineSession } from "./pipelineSessions";

/**
 * Who asks to provision, and for which pipeline (Alex, 2026-11-29: "jive provision APIs take a session token or a
 * pipeline OIDC token"). A deploy job asks for itself, and its own verified claims say which repository and environment
 * it is. A person asks for a pipeline they name, whose repository must be registered to an organization their account
 * owns; a person's session carries no claims, so nothing a person passes stands in for a job's.
 */
export type ProvisionActor = Data.TaggedEnum<{
  Pipeline: { readonly job: PipelineJob };
  /** The owner of the organization, by account: decided before this exists, and again wherever a right is written. */
  Person: { readonly accountId: Id<"accounts"> };
}>;
export const ProvisionActor = Data.taggedEnum<ProvisionActor>();

/** The asker, with the pipeline that will use what is provisioned. */
export interface ProvisionCaller {
  readonly actor: ProvisionActor;
  readonly organizationId: Id<"organizations">;
  readonly codeRepositoryId: Id<"codeRepositories">;
  readonly repository: { readonly owner: string; readonly name: string };
  /** The GitHub Actions environment the pipeline deploys from; a person may leave it out for a kind that needs none. */
  readonly maybeEnvironment: Option.Option<string>;
  readonly workflowFile: string;
}

export const pipelineProvisionCaller = (pipeline: PipelineSession): ProvisionCaller => ({
  actor: ProvisionActor.Pipeline({ job: pipeline.job }),
  organizationId: pipeline.organizationId,
  codeRepositoryId: pipeline.codeRepositoryId,
  repository: pipeline.repository,
  maybeEnvironment: Option.some(pipeline.environment),
  workflowFile: pipeline.workflowFile,
});

/** A person's caller, its repository already found among the ones their organizations have. */
export const personProvisionCaller = (input: {
  readonly accountId: Id<"accounts">;
  readonly organizationId: Id<"organizations">;
  readonly codeRepositoryId: Id<"codeRepositories">;
  readonly repository: { readonly owner: string; readonly name: string };
  readonly maybeEnvironment: Option.Option<string>;
}): ProvisionCaller => ({
  actor: ProvisionActor.Person({ accountId: input.accountId }),
  organizationId: input.organizationId,
  codeRepositoryId: input.codeRepositoryId,
  repository: input.repository,
  maybeEnvironment: input.maybeEnvironment,
  workflowFile: PIPELINE_WORKFLOW_FILE,
});

/** A GitHub Actions environment's name: never empty, since npm reads a publisher with no environment as any environment. */
export const ENVIRONMENT_NAME = /^[A-Za-z0-9._-]{1,255}$/;
