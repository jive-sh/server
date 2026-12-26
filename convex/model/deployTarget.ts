import { Array as Arr, Option } from "effect";
import type { Doc } from "../_generated/dataModel";
import { maySeedAdopt, namesItsCreator } from "./organizationOwner";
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
  readonly maybeOrganization: Option.Option<Doc<"organizations">>;
  readonly maybeRepository: Option.Option<Doc<"codeRepositories">>;
  readonly maybeBoundRepository: Option.Option<Doc<"codeRepositories">>;
  readonly chosenAsRequired: boolean;
}): DeployTarget {
  const refused = (reason: string): DeployTarget => ({ status: "refused", reason });
  if (Option.isNone(input.maybeOrganization)) return refused("the organization is not registered with Jive");
  const organization = input.maybeOrganization.value;
  const maybeServer = Option.fromUndefinedOr(organization.convexServer);
  if (Option.isNone(maybeServer)) return refused(`the organization ${organization.name} has no Convex server yet`);
  const convexServer = maybeServer.value;
  if (!maySeedAdopt(organization) && !namesItsCreator(organization)) {
    return refused(`Jive has no record of who made the organization ${organization.name}, so nothing deploys to its Convex server`);
  }
  if (Option.isNone(input.maybeRepository) || input.maybeRepository.value.organizationId !== organization._id)
    return refused(`the repository is not registered to the organization ${organization.name}`);
  const repository = input.maybeRepository.value;
  const maybeBound = Option.fromUndefinedOr(convexServer.codeRepositoryId);
  const maybeRegistration = Arr.findFirst(REGISTRATIONS, ({ organizationName }) => organizationName === organization.name);
  if (Option.exists(maybeRegistration, ({ convexServerRepositoryId }) => repository.repositoryId !== convexServerRepositoryId)) {
    return refused(`the Convex server of ${organization.name} is deployed by the repository its registration names`);
  }
  if (Option.exists(maybeBound, (bound) => bound !== repository._id)) {
    const bound = Option.match(input.maybeBoundRepository, { onNone: () => "another repository", onSome: ({ owner, name }) => `${owner}/${name}` });
    return refused(`the Convex server of ${organization.name} is deployed by ${bound}, which it is bound to`);
  }
  const verifiedOwnerMatches = Option.match(Option.fromUndefinedOr(organization.githubOwner), {
    onSome: ({ id }) => id === repository.repositoryOwnerId,
    onNone: () =>
      Option.match(maybeRegistration, {
        onSome: ({ repositories }) =>
          repositories.some(
            ({ repositoryId, repositoryOwnerId }) => repositoryId === repository.repositoryId && repositoryOwnerId === repository.repositoryOwnerId,
          ),
        // A chosen repository verifies its owner only for an organization nothing else binds: a registration's ids or a bound GitHub account decide otherwise.
        onNone: () => input.chosenAsRequired,
      }),
  });
  return { status: "allowed", convexServer, mayManageEnvironment: Option.contains(maybeBound, repository._id) && verifiedOwnerMatches };
}
