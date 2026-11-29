import { v, type Infer } from "convex/values";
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
 * - `managed`: a production deployment Jive creates in the organization's own Convex team, so each organization is
 *   billed on its own. `team` is that team's id, the only name Convex's API gives a team token.
 * - `selfHosted`: a Convex backend the person runs, at the address they gave.
 * `url` is the server's address either way. The key that deploys to it (a managed server's deploy key, a self-hosted
 * server's admin key) is sealed in the `accountKeys` component (`convexServer.ts`), never on this record.
 */
export const convexServer = v.union(
  v.object({ hosting: v.literal("managed"), url: v.string(), team: v.number() }),
  v.object({ hosting: v.literal("selfHosted"), url: v.string() }),
);
export type ConvexServer = Infer<typeof convexServer>;

/** What a person chooses when creating an organization: a team token for a managed server, or their own server and its admin key. */
export const convexServerChoice = v.union(
  v.object({ hosting: v.literal("managed"), teamToken: v.string() }),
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
 * Creates the organization's managed server in the team `teamToken` belongs to: a project whose slug is the
 * organization's name (an existing one of that slug in that team is used, so a retry after a failure adopts what the
 * earlier call made), its production deployment, and a deploy key with no expiry. The token is used for these calls
 * only and never stored. `managementApiUrl` points the calls elsewhere, for tests.
 */
export async function createManagedConvexServer(input: {
  readonly organizationName: string;
  readonly teamToken: string;
  readonly managementApiUrl: string | undefined;
}): Promise<ConvexServerWithCredential> {
  const api = { url: input.managementApiUrl ?? CONVEX_MANAGEMENT_API_URL, token: input.teamToken };
  const team = await teamOfToken(api);
  const project = await findProject(api, { team, slug: input.organizationName }) ?? await createProject(api, { team, slug: input.organizationName });
  const deployment = await ensureProductionDeployment(api, { project, region: REGION });
  const deployKey = await createDeployKey(api, { deployment, name: `jive-organization-${input.organizationName}` });
  return { server: { hosting: "managed", url: deployment.deploymentUrl, team }, credential: deployKey };
}

/** The server a person chose and the key that deploys to it: a managed one is created now, a self-hosted one is taken as given. */
export async function convexServerFor(input: {
  readonly organizationName: string;
  readonly choice: ConvexServerChoice;
  readonly managementApiUrl: string | undefined;
}): Promise<ConvexServerWithCredential> {
  if (input.choice.hosting === "selfHosted") {
    return { server: { hosting: "selfHosted", url: input.choice.url }, credential: input.choice.adminKey };
  }
  return await createManagedConvexServer({ organizationName: input.organizationName, teamToken: input.choice.teamToken, managementApiUrl: input.managementApiUrl });
}
