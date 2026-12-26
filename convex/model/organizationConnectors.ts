import { ConnectDeclarationJson, connectDeclaration, type ConnectDeclaration } from "./connectorSignInContract";
import { installedDriver } from "./connectorSignInDrivers";
import { v, type Infer } from "convex/values";
import { Array as Arr, Option, Schema, Struct, pipe } from "effect";
import { components } from "../_generated/api";
import type { Doc } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { connectorIdentity } from "./connectorIdentity";
import { publicConvexServer, publicConvexServerOf } from "./convexServers";
import { installedConnectors } from "./installedConnectors";
import { optionalField } from "./optionalField";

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

/** The login of the GitHub sign-in the organization can use; none when it can use none. */
async function connectedGithubLogin(ctx: QueryCtx, organization: Doc<"organizations">["_id"]): Promise<Option.Option<string>> {
  const github = await ctx.runQuery(components.gitHostGithub.connection.ofOrganization, { organization });
  if (github.status !== "connected") return Option.none();
  const status = await ctx.runQuery(components.gitHostGithub.connection.status, { connection: github.connection, organization });
  return status.status === "connected" ? Option.some(status.account.name) : Option.none();
}

/** Reads what is recorded of the organization. The caller has decided that whoever asks is a member. */
export async function readConnectors(ctx: QueryCtx, organization: Doc<"organizations">): Promise<Array<Infer<typeof organizationConnector>>> {
  const repositories = await ctx.db
    .query("codeRepositories")
    .withIndex("by_organization", (q) => q.eq("organizationId", organization._id))
    .collect();
  const named = new Map<string, Infer<typeof codeRepository>>(repositories.map(({ _id, owner, name }) => [_id, { owner, name }]));
  const { hasToken } = await ctx.runQuery(components.accountKeys.npmConnection.status, { organizationId: organization._id });
  const packages = await ctx.runQuery(components.packageRegistryNpm.resource.packagesOfCodeRepositories, { codeRepositoryIds: [...named.keys()] });
  const maybeConnectedLogin = await connectedGithubLogin(ctx, organization._id);
  const maybeBoundLogin = Option.map(Option.fromUndefinedOr(organization.githubOwner), ({ login }) => login);
  return [
    {
      kind: "github",
      state: Option.isSome(maybeConnectedLogin) ? "connected" : "notConnected",
      ...optionalField(
        "account",
        Option.orElse(maybeConnectedLogin, () => maybeBoundLogin),
      ),
      resources: { repositories: [...named.values()].sort((left, right) => byName(`${left.owner}/${left.name}`, `${right.owner}/${right.name}`)) },
    },
    {
      kind: "npm",
      state: hasToken ? "connected" : "notConnected",
      resources: {
        packages: Arr.getSomes(
          packages.map(({ packageName, codeRepositoryId, lastProvisionedAt }) =>
            Option.map(Option.fromUndefinedOr(named.get(codeRepositoryId)), (repository) => ({
              name: packageName,
              codeRepository: repository,
              lastProvisionedAt,
            })),
          ),
        ).sort((left, right) => byName(left.name, right.name)),
      },
    },
    Option.match(Option.fromUndefinedOr(organization.convexServer), {
      onNone: () => ({ kind: "convex" as const, state: "notConnected" as const, resources: {} }),
      onSome: (server) => ({ kind: "convex" as const, state: "connected" as const, resources: { server: publicConvexServerOf(server) } }),
    }),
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

/** The two fields clients read as null for none. */
const encodeAccountName = Schema.encodeSync(Schema.Struct({ accountName: Schema.OptionFromNullOr(Schema.String) }));
const encodeConnect = Schema.encodeSync(Schema.Struct({ connect: Schema.OptionFromNullOr(ConnectDeclarationJson) }));

type Resource = Infer<typeof connectorResource>;
type Mount = keyof typeof installedConnectors;

async function recordedResources(ctx: QueryCtx, organization: Doc<"organizations">, system: string): Promise<Resource[]> {
  if (system !== "npm" && system !== "github") return [];
  const repositories = await ctx.db
    .query("codeRepositories")
    .withIndex("by_organization", (q) => q.eq("organizationId", organization._id))
    .collect();
  if (system === "github") {
    return repositories
      .map(({ _id, owner, name }) => ({
        type: "repository",
        id: _id,
        name: owner + "/" + name,
        url: "https://github.com/" + encodeURIComponent(owner) + "/" + encodeURIComponent(name),
      }))
      .sort((left, right) => byName(left.name, right.name));
  }
  const codeRepositoryIds = new Set<string>(repositories.map(({ _id }) => _id));
  const packages = await ctx.runQuery(components.packageRegistryNpm.resource.packagesOfCodeRepositories, {
    codeRepositoryIds: [...codeRepositoryIds],
  });
  return packages
    .filter(({ codeRepositoryId }) => codeRepositoryIds.has(codeRepositoryId))
    .map(({ packageName }) => ({ type: "package", id: packageName, name: packageName }))
    .sort((left, right) => byName(left.name, right.name));
}

/** An account an organization is connected with, through one mounted connector. */
interface Attached {
  /** The account's id at its system. */
  readonly accountId: string;
  readonly connectionId: string;
  readonly accountName: string;
}

async function readMount(ctx: QueryCtx, mount: Mount, organization: string) {
  const [types, attached] = await Promise.all([
    ctx.runQuery(installedConnectors[mount].connection.types, {}),
    ctx.runQuery(installedConnectors[mount].connection.forOrganization, { organization }),
  ]);
  // Only an npm session ends for good; the other systems' connections renew themselves.
  const isEnded = (maybeExpiresAt: Option.Option<number>) =>
    connectorIdentity[mount].system === "npm" && Option.exists(maybeExpiresAt, (expiresAt) => expiresAt <= Date.now());
  const connections = attached
    .filter((connection) => !isEnded(Option.fromNullOr(connection.expiresAt)))
    .map(({ connection, account }): Attached => ({ accountId: account.id, connectionId: mount + ":" + connection, accountName: account.name }));
  return { types, connections };
}

export async function readWorkflowConnections(ctx: QueryCtx, organization: Doc<"organizations">["_id"]) {
  const groups = await Promise.all(
    Struct.keys(installedConnectors).map(async (mount) => {
      const { types, connections } = await readMount(ctx, mount, organization);
      const declared = types.map(({ provider, type }) => ({ provider, type }));
      return connections.map(({ connectionId }) => ({ connection: connectionId, system: connectorIdentity[mount].system, types: declared }));
    }),
  );
  return groups.flat();
}

/** Recorded instance names can only be assigned when there is one connection to their system. */
export async function readWorkflowResourceConnections(ctx: QueryCtx, organization: Doc<"organizations">) {
  const connections = await readWorkflowConnections(ctx, organization._id);
  const isSole = (system: string) => connections.filter((connection) => connection.system === system).length === 1;
  return Promise.all(
    connections.map(async (connection) => ({
      ...connection,
      resources: isSole(connection.system) ? await recordedResources(ctx, organization, connection.system) : [],
    })),
  );
}

/** One system in one category, gathered from every mounted connector of it. */
interface GatheredSystem {
  readonly kind: string;
  readonly identity: { readonly system: string; readonly name: string };
  readonly resourceTypes: Set<string>;
  /** By the account's id at the system, so one connected through two mounts shows once. */
  readonly accounts: Map<string, Attached>;
}

/** What a system shows of an account: an npm credential from before connectors has no account name recorded. */
interface ShownConnection {
  readonly connectionId: string;
  readonly maybeAccountName: Option.Option<string>;
}

async function showSystem(ctx: QueryCtx, organization: Doc<"organizations">, { identity, resourceTypes: gathered, accounts }: GatheredSystem) {
  const { system, name } = identity;
  const isLegacyNpm = system === "npm" && (await ctx.runQuery(components.accountKeys.npmConnection.status, { organizationId: organization._id })).hasToken;
  const maybeConnect: Option.Option<ConnectDeclaration> = isLegacyNpm ? Option.none() : Option.map(installedDriver(system), ({ driver }) => driver.declaration);
  const attached = [...accounts.values()].map(({ connectionId, accountName }): ShownConnection => ({
    connectionId,
    maybeAccountName: Option.some(accountName),
  }));
  const shown = isLegacyNpm && attached.length === 0 ? [{ connectionId: "legacy-npm", maybeAccountName: Option.none() }] : attached;
  const resourceTypes = [...gathered].sort(byName);
  // Legacy Jive resource records belong to the organization. Only a sole connection can own them unambiguously.
  const resources = shown.length === 1 ? (await recordedResources(ctx, organization, system)).filter(({ type }) => resourceTypes.includes(type)) : [];
  const nameOf = ({ maybeAccountName }: ShownConnection) => Option.getOrElse(maybeAccountName, () => "");
  return {
    system,
    name,
    connectHosts: Option.isSome(maybeConnect) ? ["app" as const] : [],
    ...encodeConnect({ connect: maybeConnect }),
    resourceTypes,
    connections: [...shown]
      .sort((left, right) => byName(nameOf(left), nameOf(right)) || byName(left.connectionId, right.connectionId))
      .map(({ connectionId, maybeAccountName }) => ({ connectionId, ...encodeAccountName({ accountName: maybeAccountName }), resources })),
  };
}

/** The new view groups the mounted connectors by their own declared providers, using their declared provider types. */
export async function readConnectorGroups(
  ctx: QueryCtx,
  organization: Doc<"organizations">,
  canConnect: boolean,
): Promise<Infer<typeof organizationConnectorGroups>> {
  const mounts = await Promise.all(
    Struct.keys(installedConnectors).map(async (mount) => ({ identity: connectorIdentity[mount], ...(await readMount(ctx, mount, organization._id)) })),
  );
  const systems = new Map<string, GatheredSystem>();
  for (const { identity, types, connections } of mounts) {
    for (const { provider: kind, type } of types) {
      const key = kind + "/" + identity.system;
      const gathered = pipe(
        Option.fromUndefinedOr(systems.get(key)),
        Option.getOrElse((): GatheredSystem => ({ kind, identity, resourceTypes: new Set(), accounts: new Map() })),
      );
      systems.set(key, gathered);
      gathered.resourceTypes.add(type);
      for (const connection of connections) {
        if (!gathered.accounts.has(connection.accountId)) gathered.accounts.set(connection.accountId, connection);
      }
    }
  }
  const shown = await Promise.all(
    [...systems.values()].map(async (gathered) => ({ kind: gathered.kind, connector: await showSystem(ctx, organization, gathered) })),
  );
  const categories = [...new Set(shown.map(({ kind }) => kind))].map((kind) => ({
    kind,
    name: kind.charAt(0).toUpperCase() + kind.slice(1).replaceAll("-", " "),
    connectors: shown
      .filter((entry) => entry.kind === kind)
      .map(({ connector }) => connector)
      .sort((left, right) => byName(left.name, right.name)),
  }));
  return { canConnect, categories: categories.sort((left, right) => byName(left.name, right.name)) };
}
