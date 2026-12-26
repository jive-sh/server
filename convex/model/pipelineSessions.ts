import { Option, pipe } from "effect";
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

/** The code repository registered by both of GitHub's immutable ids. */
export const repositoryWithIds = async (db: DatabaseReader, ids: { readonly repositoryId: string; readonly repositoryOwnerId: string }) =>
  Option.fromNullOr(
    await db
      .query("codeRepositories")
      .withIndex("by_github_ids", (q) => q.eq("repositoryId", ids.repositoryId).eq("repositoryOwnerId", ids.repositoryOwnerId))
      .unique(),
  );

/** The organization bound to a GitHub account, by GitHub's immutable id of it. */
export const organizationOfGithubOwner = async (db: DatabaseReader, githubOwnerId: string) =>
  Option.fromNullOr(
    await db
      .query("organizations")
      .withIndex("by_github_owner_id", (q) => q.eq("githubOwner.id", githubOwnerId))
      .unique(),
  );

/**
 * Opens a session for the job's code repository, found by GitHub's immutable ids, never names, registering it to its
 * owner's organization first when `repositoryRegistrationOf` says so, and giving its row the owner and name the claims
 * give it now. Answers why when there is none. Callers reach it
 * only with claims `authorizePipelineCaller` accepted.
 */
export async function insertPipelineSession(
  db: DatabaseWriter,
  input: {
    readonly caller: PipelineCaller;
    readonly tokenHash: string;
  },
): Promise<
  | { readonly status: "opened"; readonly sessionId: Id<"pipelineSessions">; readonly expiresAt: number; readonly joinedOrganization: boolean }
  | { readonly status: "unregistered"; readonly reason: string }
> {
  const { caller } = input;
  const maybeRegistered = await repositoryWithIds(db, caller);
  const maybeOwnerOrganization = Option.isSome(maybeRegistered) ? Option.none() : await organizationOfGithubOwner(db, caller.repositoryOwnerId);
  const registration = repositoryRegistrationOf({
    caller,
    maybeRegisteredRepositoryId: Option.map(maybeRegistered, ({ _id }) => _id),
    maybeOwnerOrganizationId: Option.map(maybeOwnerOrganization, ({ _id }) => _id),
  });
  if (registration._tag === "Unregistered") return { status: "unregistered", reason: registration.reason };
  // GitHub's name for it can change and be reused by another repository; the id can't, so the row follows the claims.
  const maybeRenamed = Option.filter(maybeRegistered, ({ owner, name }) => owner !== caller.repository.owner || name !== caller.repository.name);
  if (Option.isSome(maybeRenamed)) await db.patch(maybeRenamed.value._id, { owner: caller.repository.owner, name: caller.repository.name });
  const codeRepositoryId =
    registration._tag === "Registered"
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
 * The live pipeline session a presented token opens; none when it is unknown or expired, or its code repository
 * was removed since. A person's token opens no pipeline session. A session opened before sessions kept the job's
 * claims (`job`, server 0.18.0) opens nothing: it lapses within the hour, and its job signs in again.
 */
export async function livePipelineSession(db: DatabaseReader, sessionToken: string): Promise<Option.Option<PipelineSession>> {
  const tokenHash = await sha256Hex(sessionToken);
  const maybeSession = pipe(
    Option.fromNullOr(
      await db
        .query("pipelineSessions")
        .withIndex("by_token_hash", (q) => q.eq("tokenHash", tokenHash))
        .unique(),
    ),
    Option.filter(({ expiresAt }) => expiresAt > Date.now()),
  );
  if (Option.isNone(maybeSession)) return Option.none();
  const session = maybeSession.value;
  const maybeRepository = Option.fromNullOr(await db.get(session.codeRepositoryId));
  return Option.map(Option.all({ repository: maybeRepository, job: Option.fromUndefinedOr(session.job) }), ({ repository, job }) => ({
    codeRepositoryId: repository._id,
    organizationId: repository.organizationId,
    repository: session.repository,
    environment: session.environment,
    workflowFile: session.workflowFile,
    job,
  }));
}
