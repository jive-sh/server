import type { Doc } from "../_generated/dataModel";
import { maySeedAdopt } from "./organizationOwner";
import { REGISTRATIONS } from "./registrations";
import type { ConvexServer } from "./convexServers";

export type DeployTarget =
  | { readonly status: "allowed"; readonly convexServer: ConvexServer; readonly mayManageEnvironment: boolean }
  | { readonly status: "refused"; readonly reason: string };

/**
 * Whether a repository's deploy job may deploy to an organization's Convex server. Decided the same way before anything
 * is bound and again in the mutation that binds it:
 * - the database boundary has already checked a person's current owner membership;
 * - the row was made by a registration, or by the account that may create one: a row nobody can account for gets no key;
 * - the repository is registered to that organization;
 * - a registered organization's server is deployed by the repository its registration names and no other, compared on
 *   every call, whatever the row is bound to;
 * - any other server by the repository it is bound to, or by the first when it is bound to none.
 * The deploy job manages the server's environment only when the repository is the bound one and its owner is verified:
 * the GitHub account the organization is bound to, its registration's ids, or the repository its owner chose as the
 * organization's required infra-as-code repository (`chosenAsRequired`), whose row a job reaches only with both of
 * the repository's and its owner's ids (`pipelineSessions.ts`).
 */
export function deployTargetOf(input: {
  readonly organization: Doc<"organizations"> | null;
  readonly repository: Doc<"codeRepositories"> | null;
  readonly boundRepository: Doc<"codeRepositories"> | null;
  readonly chosenAsRequired: boolean;
}): DeployTarget {
  const { organization, repository, boundRepository } = input;
  const refused = (reason: string): DeployTarget => ({ status: "refused", reason });
  if (organization === null) return refused("the organization is not registered with Jive");
  if (organization.convexServer === undefined) return refused(`the organization ${organization.name} has no Convex server yet`);
  if (!maySeedAdopt(organization) && organization.createdByAccountId === undefined) {
    return refused(`Jive has no record of who made the organization ${organization.name}, so nothing deploys to its Convex server`);
  }
  if (repository === null || repository.organizationId !== organization._id) return refused(`the repository is not registered to the organization ${organization.name}`);
  const bound = organization.convexServer.codeRepositoryId;
  const registration = REGISTRATIONS.find(({ organizationName }) => organizationName === organization.name);
  if (registration !== undefined && repository.repositoryId !== registration.convexServerRepositoryId) {
    return refused(`the Convex server of ${organization.name} is deployed by the repository its registration names`);
  }
  if (bound !== undefined && bound !== repository._id) {
    return refused(`the Convex server of ${organization.name} is deployed by ${boundRepository === null ? "another repository" : `${boundRepository.owner}/${boundRepository.name}`}, which it is bound to`);
  }
  if (!registration && organization.convexServer.hosting === "selfHosted" && organization.selfHostedRepositoryProofRequired &&
      (!input.chosenAsRequired || bound !== repository._id)) {
    return refused("Confirm the infrastructure repository in organization setup before provisioning this server.");
  }
  // A chosen repository verifies its owner only for an organization nothing else binds: a registration's ids or a bound GitHub account decide otherwise.
  const chosenAndUnbound = input.chosenAsRequired && registration === undefined && organization.githubOwner === undefined;
  const verifiedOwnerMatches = chosenAndUnbound || (organization.githubOwner !== undefined
    ? organization.githubOwner.id === repository.repositoryOwnerId
    : registration?.repositories.some(({ repositoryId, repositoryOwnerId }) =>
      repositoryId === repository.repositoryId && repositoryOwnerId === repository.repositoryOwnerId,
    ) === true);
  return {
    status: "allowed",
    convexServer: organization.convexServer,
    mayManageEnvironment: bound === repository._id && verifiedOwnerMatches,
  };
}
