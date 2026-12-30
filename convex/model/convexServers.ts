import { v, type Infer } from "convex/values";
import { Option } from "effect";
import {
  cloudDeploymentNames,
  CONVEX_MANAGEMENT_API_URL,
  createDeployKey,
  productionDeploymentOf,
  projectWithSlug,
  type ConvexCloudDeployment,
  type ManagementApi,
} from "./convexManagementApi";
import { convexTeam, convexTeamAccessToken } from "./deploymentVariables";

/**
 * An organization's Convex server: the Convex app its repository deploys. Chosen when the organization is created
 * (`organizations:create`):
 * - `managed`: a project and production deployment Jive creates for the organization in Jive's own Convex team
 *   (Alex, 2026-11-29: "for now the managed orgs can just be extra convex servers in the same team"). `team` is that
 *   team's id, the only name Convex's API gives a team token.
 * - `selfHosted`: a Convex backend the person runs, at the address they gave. Its admin key is sealed in the
 *   `accountKeys` component (`convexServer.ts`), never on this record. Jive stores no managed key. Each deploy gets
 *   a one-hour key, and the organization's own connector seals a separate key for its self-connection.
 * `url` is the server's address either way. `codeRepositoryId` is the one code repository whose deploy job may deploy to
 * it: the first that provisioned it, or the one its registration names.
 */
export const convexServer = v.union(
  v.object({ hosting: v.literal("managed"), url: v.string(), team: v.number(), codeRepositoryId: v.optional(v.id("codeRepositories")) }),
  v.object({ hosting: v.literal("selfHosted"), url: v.string(), codeRepositoryId: v.optional(v.id("codeRepositories")) }),
);
export type ConvexServer = Infer<typeof convexServer>;
export type ManagedConvexServer = Extract<ConvexServer, { hosting: "managed" }>;

/** An organization's server, when Jive hosts it; none for a self-hosted one, and for an organization with no server. */
export const managedServerOf = (maybeServer: Option.Option<ConvexServer>): Option.Option<ManagedConvexServer> =>
  Option.flatMap(maybeServer, (server) => (server.hosting === "managed" ? Option.some(server) : Option.none()));

/** A server as `organizations:list` and `organizations:create` show it: how it is hosted and its address. */
export const publicConvexServer = v.union(
  v.object({ hosting: v.literal("managed"), url: v.string() }),
  v.object({ hosting: v.literal("selfHosted"), url: v.string() }),
);

export const publicConvexServerOf = (server: ConvexServer): Infer<typeof publicConvexServer> => ({ hosting: server.hosting, url: server.url });

/** What a person chooses when creating an organization: a managed server, or their own server and its admin key. */
export const convexServerChoice = v.union(
  v.object({ hosting: v.literal("managed") }),
  v.object({ hosting: v.literal("selfHosted"), url: v.string(), adminKey: v.string() }),
);

/** The implementation of kind `convex-deployment` every organization uses: its own Convex server (`convexDeploymentOrganization.ts`). */
export const CONVEX_DEPLOYMENT_IMPLEMENTATION = "jive-connector-backend-host-convex";

/** An organization name, which is also its managed server's project slug: lowercase letters, digits and inner hyphens. */
export const ORGANIZATION_NAME = /^[a-z0-9](?:[a-z0-9-]{1,62}[a-z0-9])$/;

/**
 * Convex's Management API with Jive's team access token, which this deployment holds as `CONVEX_TEAM_ACCESS_TOKEN` (set
 * by its deploy from the pipeline's secret). `CONVEX_MANAGEMENT_API_URL` points the calls elsewhere, for tests.
 */
export function jiveTeamApi(): ManagementApi {
  const token = Option.getOrThrowWith(
    convexTeamAccessToken(),
    () => new Error("this Jive server has no Convex team: its deployment lacks CONVEX_TEAM_ACCESS_TOKEN"),
  );
  return { url: Option.getOrElse(Option.fromUndefinedOr(process.env["CONVEX_MANAGEMENT_API_URL"]), () => CONVEX_MANAGEMENT_API_URL), token };
}

/** This server's own project: no organization's server is ever in it, whatever a row says. */
export const JIVE_SERVER_PROJECT = "jive-server";

/** Jive's team, which this deployment names as `CONVEX_TEAM_ID`. A server recorded in any other team is none of Jive's. */
export const jiveTeam = (): number =>
  Option.getOrThrowWith(convexTeam(), () => new Error("this Jive server has no Convex team: its deployment lacks CONVEX_TEAM_ID"));

/**
 * The deployment a managed server's deploy key may be minted for, or why none may. Reads only, so it is decided before
 * anything is bound or minted: the server is recorded in Jive's team, the project is the organization's own and never
 * this server's, and its production deployment is the one recorded.
 */
export async function mintableDeployment(input: {
  readonly organizationName: string;
  readonly server: ManagedConvexServer;
}): Promise<{ readonly status: "mintable"; readonly deployment: ConvexCloudDeployment } | { readonly status: "refused"; readonly reason: string }> {
  const refused = (reason: string) => ({ status: "refused" as const, reason });
  const team = jiveTeam();
  if (input.server.team !== team) return refused(`the Convex server of ${input.organizationName} is not in Jive's Convex team`);
  if (input.organizationName === JIVE_SERVER_PROJECT) return refused("this server's own project is no organization's");
  const api = jiveTeamApi();
  const maybeProject = await projectWithSlug(api, { team, slug: input.organizationName });
  const maybeDeployment = Option.isNone(maybeProject)
    ? Option.none()
    : await productionDeploymentOf(api, { project: maybeProject.value, maybeUrl: Option.some(input.server.url), maybeReference: Option.none() });
  if (Option.isNone(maybeDeployment) || maybeDeployment.value.deploymentUrl !== input.server.url) {
    return refused(`Jive's Convex team has no project "${input.organizationName}" whose production deployment is the one recorded`);
  }
  const deployment = maybeDeployment.value;
  const maybeOwn = await projectWithSlug(api, { team, slug: JIVE_SERVER_PROJECT });
  const ownDeployments = Option.isNone(maybeOwn) ? [] : await cloudDeploymentNames(api, { project: maybeOwn.value });
  // Not found means it can't be told apart, so no key.
  if (ownDeployments.length === 0) return refused("this server's own deployment could not be found, so no deployment can be told apart from it");
  if (ownDeployments.includes(deployment.name)) return refused("this server's own deployment is no organization's");
  return { status: "mintable", deployment };
}

/** A deploy key for that deployment, minted for one deploy and expiring after an hour; none is stored. */
export const mintDeployKey = (input: {
  readonly deployment: ConvexCloudDeployment;
  readonly keyName: string;
  readonly mayManageEnvironment: boolean;
}): Promise<string> =>
  createDeployKey(jiveTeamApi(), {
    purpose: "deploy",
    deployment: input.deployment,
    name: input.keyName,
    now: Date.now(),
    mayManageEnvironment: input.mayManageEnvironment,
  });
