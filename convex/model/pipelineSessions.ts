import { Option } from "effect";
import type { Id } from "../_generated/dataModel";
import type { DatabaseReader, DatabaseWriter } from "../_generated/server";
import type { PipelineCaller, PipelineJob } from "./pipelineCaller";
import { sha256Hex } from "./tokens";

/**
 * A code repository's pipeline session: the second way to a session (`sessions.ts`), a GitHub Actions ID token
 * exchanged by `pipelineSessions:signIn`. `insertPipelineSession` is the only code that writes one, and a test holds
 * every other file to that.
 */

/**
 * How long a pipeline session lasts: longer than a deploy job's calls take (provisioning waits up to 10 minutes for
 * another job), short enough that a token printed in a job's log is soon worthless. A job that needs Jive later
 * signs in again; it can ask GitHub for a fresh ID token at any point.
 */
export const PIPELINE_SESSION_MS = 60 * 60 * 1000;

/** What a pipeline session acts as: its registered code repository, and the job's claims checked at sign-in. */
export interface PipelineSession {
  readonly codeRepositoryId: Id<"codeRepositories">;
  readonly organizationId: Id<"organizations">;
  /** The repository's owner and name when the job signed in, which npm's trusted publisher names. */
  readonly repository: { readonly owner: string; readonly name: string };
  /** The GitHub Actions environment the job runs in. */
  readonly environment: string;
  /** The calling workflow's file name, `pipeline.yml`. */
  readonly workflowFile: string;
  readonly job: PipelineJob;
}

/**
 * Which code repository a signing-in job acts as. A repository is registered to an organization by GitHub's ids; a
 * repository nobody registered, whose owner is the GitHub account an organization is bound to, joins that
 * organization on its first sign-in, so a new repository of a registered GitHub organization needs no registering.
 */
export type RepositoryRegistration =
  | { readonly _tag: "Registered"; readonly codeRepositoryId: Id<"codeRepositories"> }
  | { readonly _tag: "JoinsOwnerOrganization"; readonly organizationId: Id<"organizations"> }
  | { readonly _tag: "Unregistered"; readonly reason: string };

export function repositoryRegistrationOf(input: {
  readonly caller: PipelineCaller;
  readonly maybeRegisteredRepositoryId: Option.Option<Id<"codeRepositories">>;
  readonly maybeOwnerOrganizationId: Option.Option<Id<"organizations">>;
}): RepositoryRegistration {
  if (Option.isSome(input.maybeRegisteredRepositoryId)) return { _tag: "Registered", codeRepositoryId: input.maybeRegisteredRepositoryId.value };
  if (Option.isSome(input.maybeOwnerOrganizationId)) return { _tag: "JoinsOwnerOrganization", organizationId: input.maybeOwnerOrganizationId.value };
  const { owner, name } = input.caller.repository;
  return {
    _tag: "Unregistered",
    reason: `${owner}/${name} (id ${input.caller.repositoryId}) is not a code repository registered with Jive, and its owner ${owner} (id ${input.caller.repositoryOwnerId}) is not a GitHub account an organization registered with Jive`,
  };
}

/**
 * Opens a session for the job's code repository, found by GitHub's immutable ids, never names, registering it to its
 * owner's organization first when `repositoryRegistrationOf` says so, and giving its row the owner and name the claims
 * give it now. Answers why when there is none. Callers reach it
 * only with claims `authorizePipelineCaller` accepted.
 */
export async function insertPipelineSession(db: DatabaseWriter, input: {
  readonly caller: PipelineCaller;
  readonly tokenHash: string;
}): Promise<
  | { readonly status: "opened"; readonly sessionId: Id<"pipelineSessions">; readonly expiresAt: number; readonly joinedOrganization: boolean }
  | { readonly status: "unregistered"; readonly reason: string }
> {
  const { caller } = input;
  const registered = await db
    .query("codeRepositories")
    .withIndex("by_github_ids", (q) => q.eq("repositoryId", caller.repositoryId).eq("repositoryOwnerId", caller.repositoryOwnerId))
    .unique();
  const ownerOrganization = registered !== null ? null : await db
    .query("organizations")
    .withIndex("by_github_owner_id", (q) => q.eq("githubOwner.id", caller.repositoryOwnerId))
    .unique();
  const registration = repositoryRegistrationOf({
    caller,
    maybeRegisteredRepositoryId: Option.fromNullishOr(registered?._id),
    maybeOwnerOrganizationId: Option.fromNullishOr(ownerOrganization?._id),
  });
  if (registration._tag === "Unregistered") return { status: "unregistered", reason: registration.reason };
  // GitHub's name for it can change and be reused by another repository; the id can't, so the row follows the claims.
  if (registered !== null && (registered.owner !== caller.repository.owner || registered.name !== caller.repository.name)) {
    await db.patch(registered._id, { owner: caller.repository.owner, name: caller.repository.name });
  }
  const codeRepositoryId = registration._tag === "Registered"
    ? registration.codeRepositoryId
    : await db.insert("codeRepositories", {
      organizationId: registration.organizationId,
      repositoryId: caller.repositoryId,
      repositoryOwnerId: caller.repositoryOwnerId,
      owner: caller.repository.owner,
      name: caller.repository.name,
    });
  const now = Date.now();
  const expiresAt = now + PIPELINE_SESSION_MS;
  const sessionId = await db.insert("pipelineSessions", {
    codeRepositoryId,
    tokenHash: input.tokenHash,
    repository: caller.repository,
    environment: caller.environment,
    workflowFile: caller.workflowFile,
    job: caller.job,
    createdAt: now,
    expiresAt,
  });
  return { status: "opened", sessionId, expiresAt, joinedOrganization: registration._tag === "JoinsOwnerOrganization" };
}

/**
 * The live pipeline session a presented token opens, or null when it is unknown or expired, or its code repository
 * was removed since. A person's token opens no pipeline session. A session opened before sessions kept the job's
 * claims (`job`, server 0.18.0) opens nothing: it lapses within the hour, and its job signs in again.
 */
export async function resolvePipelineSession(db: DatabaseReader, sessionToken: string): Promise<PipelineSession | null> {
  const tokenHash = await sha256Hex(sessionToken);
  const session = await db.query("pipelineSessions").withIndex("by_token_hash", (q) => q.eq("tokenHash", tokenHash)).unique();
  if (session === null || session.expiresAt <= Date.now() || session.job === undefined) return null;
  const repository = await db.get(session.codeRepositoryId);
  if (repository === null) return null;
  return {
    codeRepositoryId: repository._id,
    organizationId: repository.organizationId,
    repository: session.repository,
    environment: session.environment,
    workflowFile: session.workflowFile,
    job: session.job,
  };
}
