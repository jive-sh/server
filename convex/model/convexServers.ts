import { ConvexError, v, type Infer } from "convex/values";
import {
  CONVEX_MANAGEMENT_API_URL,
  createDeployKey,
  createProject,
  ensureProductionDeployment,
  findProductionDeployment,
  findProject,
  teamOfToken,
  type ConvexCloudDeployment,
  type ManagementApi,
} from "./convexManagementApi";

/**
 * An organization's Convex server: the Convex app its repository deploys. Chosen when the organization is created
 * (`organizations:create`):
 * - `managed`: a project and production deployment Jive creates for the organization in Jive's own Convex team
 *   (Alex, 2026-11-29: "for now the managed orgs can just be extra convex servers in the same team"). `team` is that
 *   team's id, the only name Convex's API gives a team token.
 * - `selfHosted`: a Convex backend the person runs, at the address they gave. Its admin key is sealed in the
 *   `accountKeys` component (`convexServer.ts`), never on this record. A managed server has no stored key: each deploy
 *   gets one minted for it, which expires after an hour.
 * `url` is the server's address either way. `codeRepositoryId` is the one code repository whose deploy job may deploy to
 * it: the first that provisioned it, or the one its registration names.
 */
export const convexServer = v.union(
  v.object({ hosting: v.literal("managed"), url: v.string(), team: v.number(), codeRepositoryId: v.optional(v.id("codeRepositories")) }),
  v.object({ hosting: v.literal("selfHosted"), url: v.string(), codeRepositoryId: v.optional(v.id("codeRepositories")) }),
);
export type ConvexServer = Infer<typeof convexServer>;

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
export const CONVEX_DEPLOYMENT_IMPLEMENTATION = "jive-resource-convex-deployment-organization";

/** An organization name, which is also its managed server's project slug: lowercase letters, digits and inner hyphens. */
export const ORGANIZATION_NAME = /^[a-z0-9](?:[a-z0-9-]{1,62}[a-z0-9])$/;

/** Where a new managed deployment is created. */
const REGION = "aws-us-east-1";

/**
 * Convex's Management API with Jive's team access token, which this deployment holds as `CONVEX_TEAM_ACCESS_TOKEN` (set
 * by its deploy from the pipeline's secret). `CONVEX_MANAGEMENT_API_URL` points the calls elsewhere, for tests.
 */
export function jiveTeamApi(): ManagementApi {
  const token = process.env.CONVEX_TEAM_ACCESS_TOKEN;
  if (token === undefined || token.trim() === "") throw new Error("this Jive server has no Convex team: its deployment lacks CONVEX_TEAM_ACCESS_TOKEN");
  return { url: process.env.CONVEX_MANAGEMENT_API_URL ?? CONVEX_MANAGEMENT_API_URL, token: token.trim() };
}

/** This server's own project: no organization's server is ever in it, whatever a row says. */
export const JIVE_SERVER_PROJECT = "jive-server";

/** Jive's team, which this deployment names as `CONVEX_TEAM_ID`. A server recorded in any other team is none of Jive's. */
export function jiveTeam(): number {
  const team = Number(process.env.CONVEX_TEAM_ID);
  if (!Number.isInteger(team) || team <= 0) throw new Error("this Jive server has no Convex team: its deployment lacks CONVEX_TEAM_ID");
  return team;
}

/**
 * Creates the organization's managed server in Jive's own Convex team: a project whose slug is the organization's name,
 * and its production deployment. A project of that slug already in the team is refused, never adopted: adopting would
 * let a deploy overwrite whatever that project runs (this server's own project included). A failure names its step: one
 * after the project exists leaves it there, and later attempts are refused until a person removes it.
 */
export async function createManagedConvexServer(input: { readonly organizationName: string }): Promise<ConvexServer> {
  const api = jiveTeamApi();
  const team = await teamOfToken(api);
  if (input.organizationName === JIVE_SERVER_PROJECT || await findProject(api, { team, slug: input.organizationName }) !== undefined) {
    throw new ConvexError(`Jive's Convex team already has a project "${input.organizationName}"; choose another name.`);
  }
  const project = await createProject(api, { team, slug: input.organizationName });
  try {
    const deployment = await ensureProductionDeployment(api, { project, region: REGION });
    return { hosting: "managed", url: deployment.deploymentUrl, team };
  } catch {
    throw new ConvexError(`The project "${input.organizationName}" was created in Jive's Convex team, but its production deployment was not. A person must remove the project before the name can be used.`);
  }
}

/**
 * The deployment a managed server's deploy key may be minted for, or why none may. Reads only, so it is decided before
 * anything is bound or minted: the server is recorded in Jive's team, the project is the organization's own and never
 * this server's, and its production deployment is the one recorded.
 */
export async function mintableDeployment(input: { readonly organizationName: string; readonly server: ConvexServer & { readonly hosting: "managed" } }): Promise<
  { readonly status: "mintable"; readonly deployment: ConvexCloudDeployment } | { readonly status: "refused"; readonly reason: string }
> {
  const refused = (reason: string) => ({ status: "refused" as const, reason });
  const team = jiveTeam();
  if (input.server.team !== team) return refused(`the Convex server of ${input.organizationName} is not in Jive's Convex team`);
  if (input.organizationName === JIVE_SERVER_PROJECT) return refused("this server's own project is no organization's");
  const api = jiveTeamApi();
  const project = await findProject(api, { team, slug: input.organizationName });
  const deployment = project === undefined ? undefined : await findProductionDeployment(api, { project });
  if (deployment === undefined || deployment.deploymentUrl !== input.server.url) {
    return refused(`Jive's Convex team has no project "${input.organizationName}" whose production deployment is the one recorded`);
  }
  const own = await findProject(api, { team, slug: JIVE_SERVER_PROJECT });
  const ownDeployment = own === undefined ? undefined : await findProductionDeployment(api, { project: own });
  // Not found means it can't be told apart, so no key.
  if (ownDeployment === undefined) return refused("this server's own deployment could not be found, so no deployment can be told apart from it");
  if (deployment.name === ownDeployment.name) return refused("this server's own deployment is no organization's");
  return { status: "mintable", deployment };
}

/** A deploy key for that deployment, minted for one deploy and expiring after an hour; none is stored. */
export const mintDeployKey = (input: { readonly deployment: ConvexCloudDeployment; readonly keyName: string }): Promise<string> =>
  createDeployKey(jiveTeamApi(), { deployment: input.deployment, name: input.keyName, now: Date.now() });
