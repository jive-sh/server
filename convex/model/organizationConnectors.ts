import { connectDeclaration } from "./connectorSignInContract";
import { driverFor } from "./connectorSignInDrivers";
import { v, type Infer } from "convex/values";
import { components } from "../_generated/api";
import type { Doc } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { connectorIdentity } from "./connectorIdentity";
import { publicConvexServer, publicConvexServerOf } from "./convexServers";
import { installedConnectors } from "./installedConnectors";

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

const connectHost = v.union(v.literal("app"), v.literal("extension"));
const connectorResource = v.object({ type: v.string(), id: v.string(), name: v.string(), url: v.optional(v.string()) });
const linkedConnector = v.object({
  connectionId: v.string(),
  accountName: v.union(v.string(), v.null()),
  resources: v.array(connectorResource),
});
const installedConnector = v.object({
  system: v.string(),
  name: v.string(),
  connectHosts: v.array(connectHost),
  connect: v.union(connectDeclaration, v.null()),
  resourceTypes: v.array(v.string()),
  connections: v.array(linkedConnector),
});
const category = v.object({ kind: v.string(), name: v.string(), connectors: v.array(installedConnector) });
export const organizationConnectorGroups = v.object({ canConnect: v.boolean(), categories: v.array(category) });

type Connector = Infer<typeof installedConnector>;
type Category = Infer<typeof category>;
type Resource = Infer<typeof connectorResource>;
type Connection = Infer<typeof linkedConnector>;
type Mount = keyof typeof installedConnectors;

async function recordedResources(ctx: QueryCtx, organization: Doc<"organizations">, system: string): Promise<Resource[]> {
  if (system !== "npm" && system !== "github") return [];
  const repositories = await ctx.db.query("codeRepositories").withIndex("by_organization", (q) => q.eq("organizationId", organization._id)).collect();
  if (system === "github") {
    return repositories.map(({ _id, owner, name }) => ({
      type: "repository", id: _id, name: owner + "/" + name,
      url: "https://github.com/" + encodeURIComponent(owner) + "/" + encodeURIComponent(name),
    })).sort((left, right) => byName(left.name, right.name));
  }
  const codeRepositoryIds = new Set<string>(repositories.map(({ _id }) => _id));
  const packages = await ctx.runQuery(components.packageRegistryNpm.resource.packagesOfCodeRepositories, {
    codeRepositoryIds: [...codeRepositoryIds],
  });
  return packages.filter(({ codeRepositoryId }) => codeRepositoryIds.has(codeRepositoryId))
    .map(({ packageName }) => ({ type: "package", id: packageName, name: packageName }))
    .sort((left, right) => byName(left.name, right.name));
}

async function attachedAccounts(ctx: QueryCtx, mount: Mount, organization: string) {
  if (mount === "computeDigitalOcean") {
    const { connection } = installedConnectors.computeDigitalOcean;
    const selected = await ctx.runQuery(connection.ofOrganization, { organization });
    if (selected.status !== "connected") return [];
    const found = await ctx.runQuery(connection.status, { connection: selected.connection, organization });
    return found.status === "connected" ? [{ connection: selected.connection, account: found.account, expiresAt: found.expiresAt }] : [];
  }
  return ctx.runQuery(installedConnectors[mount].connection.forOrganization, { organization });
}

async function readMount(ctx: QueryCtx, mount: Mount, organization: string) {
  const [types, attached] = await Promise.all([
    ctx.runQuery(installedConnectors[mount].connection.types, {}),
    attachedAccounts(ctx, mount, organization),
  ]);
  return {
    types,
    connections: attached.filter(({ expiresAt }) =>
      connectorIdentity[mount].system !== "npm" || expiresAt === null || expiresAt > Date.now()
    ).map(({ connection: id, account }) => ({
      id: account.id,
      connection: { connectionId: mount + ":" + id, accountName: account.name, resources: [] } satisfies Connection,
    })),
  };
}

export async function readWorkflowConnections(ctx: QueryCtx, organization: Doc<"organizations">["_id"]) {
  const mounts = Object.keys(installedConnectors) as Mount[];
  const groups = await Promise.all(mounts.map(async (mount) => {
    const { types, connections } = await readMount(ctx, mount, organization);
    const declared = types.map(({ provider, type }) => ({ provider, type }));
    return connections.map(({ connection }) => ({
      connection: connection.connectionId,
      system: connectorIdentity[mount].system,
      types: declared,
    }));
  }));
  return groups.flat();
}

/** The new view groups the mounted connectors by their own declared providers, using their declared provider types. */
export async function readConnectorGroups(ctx: QueryCtx, organization: Doc<"organizations">, canConnect: boolean): Promise<Infer<typeof organizationConnectorGroups>> {
  const categories = new Map<string, Category>();
  const mounts = Object.keys(installedConnectors) as Mount[];
  const read = await Promise.all(mounts.map(async (mount) => ({ mount, ...await readMount(ctx, mount, organization._id) })));
  const systems = new Map<string, { connector: Connector; accounts: Map<string, Connection> }>();
  for (const { mount, types, connections } of read) {
    const identity = connectorIdentity[mount];
    const kinds = new Set(types.map(({ provider }) => provider));
    for (const kind of kinds) {
      const name = kind.charAt(0).toUpperCase() + kind.slice(1).replaceAll("-", " ");
      const group = categories.get(kind) ?? { kind, name, connectors: [] };
      categories.set(kind, group);
      const key = kind + "/" + identity.system;
      let system = systems.get(key);
      if (system === undefined) {
        const connect = driverFor(identity.system)?.driver.declaration ?? null;
        const connector = {
          system: identity.system, name: identity.name, connectHosts: connect === null ? [] : ["app"],
          connect, resourceTypes: [], connections: [],
        } satisfies Connector;
        system = { connector, accounts: new Map() };
        group.connectors.push(connector);
        systems.set(key, system);
      }
      const sameCategory = types.filter(({ provider }) => provider === kind).map(({ type }) => type);
      system.connector.resourceTypes = [...new Set([...system.connector.resourceTypes, ...sameCategory])].sort(byName);
      for (const { id, connection } of connections) {
        if (!system.accounts.has(id)) system.accounts.set(id, { ...connection });
      }
    }
  }
  for (const { connector, accounts } of systems.values()) {
    connector.connections = [...accounts.values()];
    if (connector.system === "npm") {
      const legacy = await ctx.runQuery(components.accountKeys.npmConnection.status, { organizationId: organization._id });
      if (legacy.hasToken) {
        connector.connect = null;
        connector.connectHosts = [];
        if (connector.connections.length === 0) connector.connections.push({ connectionId: "legacy-npm", accountName: null, resources: [] });
      }
    }
    // Legacy Jive resource records belong to the organization. Only a sole connection can own them unambiguously.
    const soleConnection = connector.connections.length === 1 ? connector.connections[0] : undefined;
    if (soleConnection !== undefined) {
      const resources = await recordedResources(ctx, organization, connector.system);
      soleConnection.resources = resources.filter(({ type }) => connector.resourceTypes.includes(type));
    }
    connector.connections.sort((left, right) => byName(left.accountName ?? "", right.accountName ?? "") || byName(left.connectionId, right.connectionId));
  }
  return {
    canConnect,
    categories: [...categories.values()].sort((left, right) => byName(left.name, right.name)).map((entry) => ({
      ...entry, connectors: entry.connectors.sort((left, right) => byName(left.name, right.name)),
    })),
  };
}
