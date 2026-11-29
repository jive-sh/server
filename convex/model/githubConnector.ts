import { Data, Effect, Option } from "effect";
import type { ActionCtx } from "../_generated/server";
import { githubAppSession } from "../githubApp";
import { authorizeSharedPipelineDeployJob } from "./connectorPermissions";
import type { Connector } from "./connectors";
import { installUrlFor, mintInstallationToken, repositoryInstallation, type GithubPermissions, type InstallationToken } from "./githubApp";

/**
 * GitHub: Jive's GitHub App (`githubApp.ts`), installed on a GitHub organization, from which Jive mints a token for one
 * caller: limited to one repository, carrying only the permissions that caller uses, valid for an hour. Two callers:
 * - the shared pipeline's deploy job of a GitHub Pages site, handed `GH_PAGES_DEPLOY_TOKEN` (`githubConnector`):
 *   contents write and pages read on its own repository, which the job's ID token names, never one it asks for;
 * - a worker reading a repository's checks and Actions runs (`githubTokens:forReading`), signed in as a Jive account
 *   `GITHUB_READERS` lets read that repository's GitHub organization: checks read and actions read.
 */

/** The token is refused, with a reason the caller's log shows. */
export class GithubTokenRefused extends Data.TaggedError("GithubTokenRefused")<{ readonly reason: string }> {}

/** What a GitHub Pages deploy pushes `gh-pages` and reads its Pages build with (jive-abstract-app-github-pages). */
export const PAGES_DEPLOY_PERMISSIONS: GithubPermissions = { contents: "write", pages: "read" };

/** What a worker reads a commit's check runs and Actions runs with. */
export const READ_CHECKS_PERMISSIONS: GithubPermissions = { checks: "read", actions: "read" };

/**
 * The Jive accounts, by handle, that may read the checks and Actions runs of a GitHub organization's repositories
 * through Jive's GitHub App, and only those (`READ_CHECKS_PERMISSIONS`). Scaffolding until Jive records which accounts
 * belong to an organization (README, "Not built yet"); public, like `registrations.ts`. `fir-brick-lens` is the account
 * the machine running open-empires' decomp workers is signed in as.
 */
export const GITHUB_READERS: ReadonlyArray<{ readonly githubOwner: { readonly id: string; readonly login: string }; readonly accountUsernames: ReadonlyArray<string> }> = [
  { githubOwner: { id: "262308468", login: "open-empires" }, accountUsernames: ["fir-brick-lens"] },
];

/** Whether the account `username` may read checks on repositories of the GitHub account `githubOwnerId`. */
export function authorizeGithubReader(input: { readonly username: string; readonly githubOwnerId: string; readonly githubOwnerLogin: string }): Effect.Effect<void, GithubTokenRefused> {
  const readers = GITHUB_READERS.find((entry) => entry.githubOwner.id === input.githubOwnerId);
  if (readers === undefined || !readers.accountUsernames.includes(input.username)) {
    return Effect.fail(new GithubTokenRefused({ reason: `the account ${input.username} may not read the checks of ${input.githubOwnerLogin}'s repositories through Jive` }));
  }
  return Effect.void;
}

/** A token for `owner/name` with exactly `permissions`, from the app's installation covering that repository. */
export async function mintRepositoryToken(ctx: ActionCtx, input: {
  readonly owner: string;
  readonly name: string;
  readonly permissions: GithubPermissions;
  /** Decides, from the installation's GitHub account, whether the caller may have the token. */
  readonly authorizeOwner: (account: { readonly id: string; readonly login: string }) => Effect.Effect<void, GithubTokenRefused>;
}): Promise<{ readonly status: "issued"; readonly token: InstallationToken } | { readonly status: "refused"; readonly reason: string }> {
  const maybeApp = await githubAppSession(ctx);
  if (Option.isNone(maybeApp)) return { status: "refused", reason: "Jive has no GitHub App yet; it is created at /github-app on Jive's server" };
  const { slug, jwt } = maybeApp.value;
  const maybeInstallation = await repositoryInstallation({ jwt, owner: input.owner, name: input.name });
  if (Option.isNone(maybeInstallation)) {
    return { status: "refused", reason: `Jive's GitHub App ${slug} is not installed with access to ${input.owner}/${input.name}; install it at ${installUrlFor(slug)}` };
  }
  const installation = maybeInstallation.value;
  const allowed = await Effect.runPromise(Effect.result(input.authorizeOwner(installation.account)));
  if (allowed._tag === "Failure") return { status: "refused", reason: allowed.failure.reason };
  const token = await mintInstallationToken({ jwt, installationId: installation.installationId, name: input.name, permissions: input.permissions });
  return { status: "issued", token };
}

/**
 * The GitHub connector for the shared pipeline: `GH_PAGES_DEPLOY_TOKEN`, a token for the job's own repository (the one
 * its ID token named at sign-in) with `PAGES_DEPLOY_PERMISSIONS`, to the deploy job npm's rule allows
 * (`authorizeSharedPipelineDeployJob`). The repository belongs to the job's organization by sign-in, so the installation
 * on its owner is the organization's.
 */
export const githubConnector: Connector = {
  name: "github",
  variables: ["GH_PAGES_DEPLOY_TOKEN"],
  authorize: (session) => authorizeSharedPipelineDeployJob(session.job),
  async issue(ctx, { session }) {
    const minted = await mintRepositoryToken(ctx, {
      owner: session.repository.owner,
      name: session.repository.name,
      permissions: PAGES_DEPLOY_PERMISSIONS,
      authorizeOwner: () => Effect.void,
    });
    if (minted.status === "refused") return minted;
    return { status: "issued", variables: { GH_PAGES_DEPLOY_TOKEN: minted.token.token } };
  },
};
