import { v, type Infer } from "convex/values";
import { components } from "../_generated/api";
import type { Doc } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { publicConvexServer, publicConvexServerOf } from "./convexServers";

/**
 * The outside systems an organization can be connected to, whether it is, and the resources Jive holds under each
 * (`organizations:connectors`). Only what is recorded: no credential, and GitHub and npm are asked nothing.
 * - `github`: connected when the organization can use a GitHub sign-in. The account is the connected login when
 *   available, or the organization's bound GitHub login. Its resources are the recorded repositories.
 * - `npm`: connected once Jive holds an npm token for the organization, whether or not npm still accepts it. Its
 *   resources are the packages Jive made ready to publish from one of those repositories.
 * - `convex`: connected once the organization has its Convex server, its one resource.
 */

const state = v.union(v.literal("connected"), v.literal("notConnected"));
const codeRepository = v.object({ owner: v.string(), name: v.string() });

export const organizationConnector = v.union(
  v.object({ kind: v.literal("github"), state, account: v.optional(v.string()), resources: v.object({ repositories: v.array(codeRepository) }) }),
  v.object({
    kind: v.literal("npm"),
    state,
    resources: v.object({ packages: v.array(v.object({ name: v.string(), codeRepository, lastProvisionedAt: v.number() })) }),
  }),
  v.object({ kind: v.literal("convex"), state, resources: v.object({ server: v.optional(publicConvexServer) }) }),
);

const byName = (left: string, right: string) => left.localeCompare(right);

/** Reads what is recorded of the organization. The caller has decided that whoever asks is a member. */
export async function readConnectors(ctx: QueryCtx, organization: Doc<"organizations">): Promise<Array<Infer<typeof organizationConnector>>> {
  const repositories = await ctx.db.query("codeRepositories").withIndex("by_organization", (q) => q.eq("organizationId", organization._id)).collect();
  const named = new Map<string, Infer<typeof codeRepository>>(repositories.map(({ _id, owner, name }) => [_id, { owner, name }]));
  const { hasToken } = await ctx.runQuery(components.accountKeys.npmConnection.status, { organizationId: organization._id });
  const packages = await ctx.runQuery(components.packageRegistryNpm.resource.packagesOfCodeRepositories, { codeRepositoryIds: [...named.keys()] });
  const github = await ctx.runQuery(components.gitHostGithub.connection.ofOrganization, { organization: organization._id });
  const githubStatus = github.status === "connected"
    ? await ctx.runQuery(components.gitHostGithub.connection.status, { connection: github.connection, organization: organization._id })
    : github;
  const server = organization.convexServer;
  return [
    {
      kind: "github",
      state: githubStatus.status === "connected" ? "connected" : "notConnected",
      ...(githubStatus.status === "connected"
        ? { account: githubStatus.account.name }
        : organization.githubOwner === undefined ? {} : { account: organization.githubOwner.login }),
      resources: { repositories: [...named.values()].sort((left, right) => byName(`${left.owner}/${left.name}`, `${right.owner}/${right.name}`)) },
    },
    {
      kind: "npm",
      state: hasToken ? "connected" : "notConnected",
      resources: { packages: packages.flatMap(({ packageName, codeRepositoryId, lastProvisionedAt }) => {
        const repository = named.get(codeRepositoryId);
        return repository === undefined ? [] : [{ name: packageName, codeRepository: repository, lastProvisionedAt }];
      }).sort((left, right) => byName(left.name, right.name)) },
    },
    server === undefined
      ? { kind: "convex", state: "notConnected", resources: {} }
      : { kind: "convex", state: "connected", resources: { server: publicConvexServerOf(server) } },
  ];
}
