import { Option } from "effect";
import { CONVEX_DEPLOYMENT_IMPLEMENTATION } from "./convexServers";

/**
 * The organizations, code repositories and resource implementations every deploy registers (`deploys:afterDeploy`),
 * idempotently, so a repository's pipeline can sign in without a deployment admin running `seed:*` by hand. GitHub's
 * ids are not secret; `gh api repos/<owner>/<name> --jq '.id, .owner.id'` reads a repository's, and
 * `gh api orgs/<owner> --jq .id` an organization's. Scaffolding until `organizations.create` and
 * `codeRepositories.provision` exist (design doc §3, §12 step 3).
 */

export interface Registration {
  readonly organizationName: string;
  /**
   * The GitHub organization or user the organization is bound to: every repository it owns joins the organization on
   * its pipeline's first sign-in, so none of them is listed in `repositories`.
   */
  readonly githubOwner: Option.Option<{ readonly id: string; readonly login: string }>;
  readonly repositories: ReadonlyArray<{ readonly repositoryId: string; readonly repositoryOwnerId: string; readonly owner: string; readonly name: string }>;
  /** The implementation the organization uses for each resource kind. */
  readonly resourceImplementations: Readonly<Record<string, string>>;
  /**
   * The deployment variable holding the organization's npm token, which each deploy stores as its npm connection. For
   * jive-sh, whose npm account is the one this server's own pipeline publishes `@jive-sh/server-client` with, it is
   * `NPM_TOKEN`, set from that pipeline's secret of the same name (`package.json`'s `fromSecret`): replacing that one
   * secret, then deploying, replaces the token every jive-sh pipeline is handed.
   */
  readonly npmConnectionFromDeploymentVariable: Option.Option<string>;
  /**
   * The deployment variable holding a team access token of the organization's own Convex team, with which a deploy
   * creates the organization's managed Convex server when it has none (`model/convexServers.ts`). For jive-sh it is
   * `CONVEX_TEAM_ACCESS_TOKEN`, Jive's own team, which this server's deployment already holds: jive-sh is Jive, so its
   * server is billed to Jive's team.
   */
  readonly managedConvexServerFromDeploymentVariable: Option.Option<string>;
}

export const REGISTRATIONS: ReadonlyArray<Registration> = [
  {
    organizationName: "open-empires",
    githubOwner: Option.none(),
    repositories: [{ repositoryId: "1475377365", repositoryOwnerId: "262308468", owner: "open-empires", name: "open-empires-organization" }],
    resourceImplementations: { "convex-deployment": CONVEX_DEPLOYMENT_IMPLEMENTATION },
    npmConnectionFromDeploymentVariable: Option.none(),
    managedConvexServerFromDeploymentVariable: Option.none(),
  },
  {
    organizationName: "jive-sh",
    githubOwner: Option.some({ id: "214628231", login: "jive-sh" }),
    repositories: [],
    resourceImplementations: { "convex-deployment": CONVEX_DEPLOYMENT_IMPLEMENTATION },
    npmConnectionFromDeploymentVariable: Option.some("NPM_TOKEN"),
    managedConvexServerFromDeploymentVariable: Option.some("CONVEX_TEAM_ACCESS_TOKEN"),
  },
];
