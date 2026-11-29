import { ConvexError, v, type Infer } from "convex/values";
import {
  CONVEX_MANAGEMENT_API_URL,
  createDeployKey,
  createProject,
  ensureProductionDeployment,
  findProject,
  teamOfToken,
} from "./convexManagementApi";

/**
 * An organization's Convex server: the Convex app its repository deploys. Chosen when the organization is created
 * (`organizations:create`):
 * - `managed`: a project and production deployment Jive creates for the organization in Jive's own Convex team
 *   (Alex, 2026-11-29: "for now the managed orgs can just be extra convex servers in the same team"). `team` is that
 *   team's id, the only name Convex's API gives a team token.
 * - `selfHosted`: a Convex backend the person runs, at the address they gave.
 * `url` is the server's address either way. The key that deploys to it (a managed server's deploy key, a self-hosted
 * server's admin key) is sealed in the `accountKeys` component (`convexServer.ts`), never on this record.
 */
export const convexServer = v.union(
  v.object({ hosting: v.literal("managed"), url: v.string(), team: v.number() }),
  v.object({ hosting: v.literal("selfHosted"), url: v.string() }),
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
export type ConvexServerChoice = Infer<typeof convexServerChoice>;

/** A server and the key that deploys to it. */
export interface ConvexServerWithCredential {
  readonly server: ConvexServer;
  readonly credential: string;
}

/** The implementation of kind `convex-deployment` every organization uses: its own Convex server (`convexDeploymentOrganization.ts`). */
export const CONVEX_DEPLOYMENT_IMPLEMENTATION = "jive-resource-convex-deployment-organization";

/** An organization name, which is also its managed server's project slug: lowercase letters, digits and inner hyphens. */
export const ORGANIZATION_NAME = /^[a-z0-9](?:[a-z0-9-]{1,62}[a-z0-9])$/;

/** Where a new managed deployment is created. */
const REGION = "aws-us-east-1";

/**
 * Creates the organization's managed server in Jive's own Convex team, whose team access token this deployment holds
 * as `CONVEX_TEAM_ACCESS_TOKEN` (set by its deploy from the pipeline's secret): a project whose slug is the
 * organization's name, its production deployment, and a deploy key with no expiry. A project of that slug already in the
 * team is refused, never adopted: anyone signed in names the organization, and adopting would mint a key to deploy over
 * whatever that project runs (this server's own project included). `CONVEX_MANAGEMENT_API_URL` points the calls
 * elsewhere, for tests.
 */
export async function createManagedConvexServer(input: { readonly organizationName: string }): Promise<ConvexServerWithCredential> {
  const token = process.env.CONVEX_TEAM_ACCESS_TOKEN;
  if (token === undefined || token.trim() === "") throw new Error("this Jive server has no Convex team to create servers in: its deployment lacks CONVEX_TEAM_ACCESS_TOKEN");
  const api = { url: process.env.CONVEX_MANAGEMENT_API_URL ?? CONVEX_MANAGEMENT_API_URL, token: token.trim() };
  const team = await teamOfToken(api);
  if (await findProject(api, { team, slug: input.organizationName }) !== undefined) {
    throw new ConvexError(`Jive's Convex team already has a project "${input.organizationName}"; choose another name.`);
  }
  const project = await createProject(api, { team, slug: input.organizationName });
  const deployment = await ensureProductionDeployment(api, { project, region: REGION });
  const deployKey = await createDeployKey(api, { deployment, name: `jive-organization-${input.organizationName}` });
  return { server: { hosting: "managed", url: deployment.deploymentUrl, team }, credential: deployKey };
}

/** The server a person chose and the key that deploys to it: a managed one is created now, a self-hosted one is taken as given. */
export async function convexServerFor(input: { readonly organizationName: string; readonly choice: ConvexServerChoice }): Promise<ConvexServerWithCredential> {
  if (input.choice.hosting === "selfHosted") {
    return { server: { hosting: "selfHosted", url: input.choice.url }, credential: input.choice.adminKey };
  }
  return await createManagedConvexServer({ organizationName: input.organizationName });
}
