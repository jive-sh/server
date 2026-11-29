/**
 * The organizations, code repositories and resource implementations every deploy registers (`deploys:afterDeploy`),
 * idempotently, so a repository's pipeline can sign in without a deployment admin running `seed:*` by hand. GitHub's
 * ids are not secret; `gh api repos/<owner>/<name> --jq '.id, .owner.id'` reads them. Scaffolding until
 * `organizations.create` and `codeRepositories.provision` exist (design doc §3, §12 step 3).
 */

export interface Registration {
  readonly organizationName: string;
  readonly repositories: ReadonlyArray<{ readonly repositoryId: string; readonly repositoryOwnerId: string; readonly owner: string; readonly name: string }>;
  /** The implementation the organization uses for each resource kind. */
  readonly resourceImplementations: Readonly<Record<string, string>>;
}

export const REGISTRATIONS: ReadonlyArray<Registration> = [
  {
    organizationName: "open-empires",
    repositories: [{ repositoryId: "1475377365", repositoryOwnerId: "262308468", owner: "open-empires", name: "open-empires-organization" }],
    resourceImplementations: { "convex-deployment": "jive-resource-convex-deployment-cloud" },
  },
];
