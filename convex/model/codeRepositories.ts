import { ConvexError, v, type Infer } from "convex/values";
import { Option } from "effect";
import type { Doc, Id } from "../_generated/dataModel";
import type { DatabaseReader, DatabaseWriter } from "../_generated/server";
import type { ConvexServer } from "./convexServers";
import { everyDocument } from "./documents";
import { organizationOfGithubOwner, repositoryWithIds } from "./pipelineSessions";

/** A GitHub account login (organization or user): 1 to 39 letters, digits or inner hyphens. */
const GITHUB_OWNER_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;

/** A GitHub repository name: 1 to 100 letters, digits, dots, underscores or hyphens, never `.` or `..`. */
const GITHUB_REPOSITORY_NAME = /^[A-Za-z0-9._-]{1,100}$/;

/** A GitHub immutable numeric id (`repository_id` or `repository_owner_id`): positive decimal integer string. */
const GITHUB_IMMUTABLE_ID = /^[1-9][0-9]{0,19}$/;

/** The deploying GitHub repository supplied when creating or binding an organization. */
export const deployingRepository = v.object({
  owner: v.string(),
  name: v.string(),
  immutableId: v.string(),
  ownerImmutableId: v.string(),
});
export type DeployingRepository = Infer<typeof deployingRepository>;

/** Validates a deploying GitHub repository's owner, name and immutable numeric ids. Returns none when valid. */
export function validateDeployingRepository(repository: DeployingRepository): Option.Option<string> {
  if (!GITHUB_OWNER_LOGIN.test(repository.owner)) return Option.some("The GitHub repository owner is invalid.");
  if (!GITHUB_REPOSITORY_NAME.test(repository.name) || repository.name === "." || repository.name === "..") {
    return Option.some("The GitHub repository name is invalid.");
  }
  if (!GITHUB_IMMUTABLE_ID.test(repository.immutableId)) {
    return Option.some("The GitHub repository immutable id must be a positive numeric string.");
  }
  if (!GITHUB_IMMUTABLE_ID.test(repository.ownerImmutableId)) {
    return Option.some("The GitHub repository owner immutable id must be a positive numeric string.");
  }
  return Option.none();
}

/** Whether a persisted `codeRepositories` row carries the same immutable GitHub repository and owner ids. */
export const repositoryMatchesDeploying = (
  row: Pick<Doc<"codeRepositories">, "repositoryId" | "repositoryOwnerId">,
  repository: DeployingRepository,
): boolean => row.repositoryId === repository.immutableId && row.repositoryOwnerId === repository.ownerImmutableId;

/** Every code repository registered to the organization. */
export const codeRepositoriesOf = (db: DatabaseReader, organizationId: Id<"organizations">): Promise<ReadonlyArray<Doc<"codeRepositories">>> =>
  everyDocument(
    db.query("codeRepositories").withIndex("by_organization", (q) => q.eq("organizationId", organizationId)),
    "code repositories in this organization",
  );

/**
 * Checks whether `repository` may be bound as the deploying repository of `maybeOrganization` (or a new organization
 * when `maybeOrganization` is none). Returns the refusal reason if invalid or conflicting, or none when allowed.
 */
export async function deployingRepositoryConflict(
  db: DatabaseReader,
  input: {
    readonly maybeOrganization: Option.Option<Doc<"organizations">>;
    readonly repository: DeployingRepository;
  },
): Promise<Option.Option<string>> {
  const { maybeOrganization, repository } = input;
  const maybeInvalid = validateDeployingRepository(repository);
  if (Option.isSome(maybeInvalid)) return maybeInvalid;
  const belongsElsewhere = `${repository.owner}/${repository.name} belongs to another organization.`;
  const sameIds = await everyDocument(
    db.query("codeRepositories").withIndex("by_github_ids", (q) => q.eq("repositoryId", repository.immutableId)),
    "code repositories with this GitHub id",
  );
  if (Option.isNone(maybeOrganization)) {
    if (sameIds.length > 0) return Option.some(belongsElsewhere);
  } else {
    const organization = maybeOrganization.value;
    if (sameIds.some(({ organizationId }) => organizationId !== organization._id)) return Option.some(belongsElsewhere);
    if (sameIds.some(({ organizationId, repositoryOwnerId }) => organizationId === organization._id && repositoryOwnerId !== repository.ownerImmutableId)) {
      return Option.some(`${organization.name} already has a conflicting code repository registered.`);
    }
  }
  const maybeOwnerOrganization = await organizationOfGithubOwner(db, repository.ownerImmutableId);
  if (Option.exists(maybeOwnerOrganization, ({ _id }) => !Option.exists(maybeOrganization, (organization) => organization._id === _id))) {
    return Option.some(belongsElsewhere);
  }
  if (Option.isSome(maybeOrganization)) {
    const organization = maybeOrganization.value;
    if (Option.exists(Option.fromUndefinedOr(organization.githubOwner), ({ id }) => id !== repository.ownerImmutableId)) {
      return Option.some(`${organization.name} is already bound to another GitHub account.`);
    }
    const existingRepositories = await codeRepositoriesOf(db, organization._id);
    if (existingRepositories.some((row) => !repositoryMatchesDeploying(row, repository))) {
      return Option.some(`${organization.name} already has a conflicting code repository registered.`);
    }
  }
  return Option.none();
}

/**
 * Atomically binds an unbound organization's Convex server to its deploying GitHub repository and GitHub owner.
 * Refuses if the server is already bound or if any repository or GitHub owner conflict exists.
 */
export async function bindDeployingRepository(
  db: DatabaseWriter,
  input: {
    readonly organization: Doc<"organizations">;
    readonly server: ConvexServer;
    readonly repository: DeployingRepository;
  },
): Promise<Id<"codeRepositories">> {
  const { organization, server, repository } = input;
  if (Option.isSome(Option.fromUndefinedOr(server.codeRepositoryId))) {
    throw new ConvexError(`${organization.name}'s Convex server is already bound to a deploying repository.`);
  }
  const maybeConflict = await deployingRepositoryConflict(db, {
    maybeOrganization: Option.some(organization),
    repository,
  });
  if (Option.isSome(maybeConflict)) throw new ConvexError(maybeConflict.value);
  const maybeExisting = await repositoryWithIds(db, {
    repositoryId: repository.immutableId,
    repositoryOwnerId: repository.ownerImmutableId,
  });
  let codeRepositoryId: Id<"codeRepositories">;
  if (Option.isSome(maybeExisting)) {
    codeRepositoryId = maybeExisting.value._id;
    if (maybeExisting.value.owner !== repository.owner || maybeExisting.value.name !== repository.name) {
      await db.patch(codeRepositoryId, {
        owner: repository.owner,
        name: repository.name,
      });
    }
  } else {
    codeRepositoryId = await db.insert("codeRepositories", {
      organizationId: organization._id,
      repositoryId: repository.immutableId,
      repositoryOwnerId: repository.ownerImmutableId,
      owner: repository.owner,
      name: repository.name,
    });
  }
  await db.patch(organization._id, {
    convexServer: { ...server, codeRepositoryId },
    githubOwner: { id: repository.ownerImmutableId, login: repository.owner },
  });
  return codeRepositoryId;
}
