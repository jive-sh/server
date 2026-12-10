import { Effect, Result, Schema, SchemaIssue, pipe } from "effect";

/**
 * The calls to Convex's Management API (https://docs.convex.dev/management-api, schema at
 * https://api.convex.dev/v1/openapi.json) that creating a managed organization's Convex server makes, authenticated
 * with Jive's team access token. The same requests jive-abstract-backend-convex's deploy makes (its
 * `src/internal/modules/convex-management-api/impl.ts`). No token or deploy key is ever put in an error or a log.
 */

export const CONVEX_MANAGEMENT_API_URL = "https://api.convex.dev/v1";

/** What every call needs: where the API is (a fake in tests) and the team token. */
export interface ManagementApi {
  readonly url: string;
  readonly token: string;
}

export interface ConvexProject {
  readonly id: number;
  readonly slug: string;
}

export interface ConvexCloudDeployment {
  /** Convex's generated name, e.g. `happy-otter-123`. */
  readonly name: string;
  readonly deploymentUrl: string;
}

const Project = Schema.Struct({ id: Schema.Number, slug: Schema.String });
const CloudDeployment = Schema.Struct({ name: Schema.String, deploymentType: Schema.String, deploymentUrl: Schema.String, kind: Schema.Literal("cloud"), reference: Schema.optionalKey(Schema.String) });
const ListedDeployment = Schema.Union([CloudDeployment, Schema.Struct({ kind: Schema.Literal("local") })]);
const DeployKey = Schema.Struct({ deployKey: Schema.String });
/** How long a minted deploy key lives: long enough for the deploy job that asked to push, then it expires on its own. */
export const DEPLOY_KEY_LIFETIME_MS = 60 * 60 * 1000;
const TeamTokenDetails = Schema.Struct({ type: Schema.Literal("teamToken"), teamId: Schema.Number });

/**
 * What a minted deploy key may do: push code, run functions after the push (internal ones included), and read the
 * deployment's tables. An organization's deploy reads a replaced connector component's tables to move its connections
 * into the connector replacing it. Reading adds nothing the key couldn't already do, since it can push a function that
 * reads any table.
 */
const DEPLOY_KEY_ACTIONS = [
  "deployment:deploy",
  "deployment:functions:runInternalQueries",
  "deployment:functions:runInternalMutations",
  "deployment:functions:runInternalActions",
  "deployment:data:view",
] as const;

const formatIssue = SchemaIssue.makeFormatterDefault();

async function decode<A>(schema: Schema.Codec<A, unknown>, value: unknown, purpose: string): Promise<A> {
  const decoded = await Effect.runPromise(Effect.result(pipe(Schema.decodeUnknownEffect(schema)(value), Effect.mapError((e) => formatIssue(e.issue)))));
  if (Result.isFailure(decoded)) throw new Error(`Convex's answer to ${purpose} is not in the shape Jive reads`);
  return decoded.success;
}

/** One request, answering its status and JSON for a success or a 404; any other status fails naming the call and the status, never Convex's reply, since a deploy log is public. */
async function request(api: ManagementApi, input: {
  readonly method: "GET" | "POST";
  readonly path: string;
  readonly body?: unknown;
  readonly purpose: string;
}): Promise<{ readonly status: number; readonly json: unknown }> {
  const response = await fetch(`${api.url}${input.path}`, {
    method: input.method,
    headers: { authorization: `Bearer ${api.token}`, ...(input.body === undefined ? {} : { "content-type": "application/json" }) },
    ...(input.body === undefined ? {} : { body: JSON.stringify(input.body) }),
  });
  const text = await response.text();
  if (!response.ok && response.status !== 404) {
    throw new Error(`Convex refused to ${input.purpose}: HTTP ${response.status}`);
  }
  try {
    return { status: response.status, json: text === "" ? null : JSON.parse(text) };
  } catch {
    // Not the parser's own error, which repeats part of the reply.
    throw new Error(`Convex's answer to ${input.purpose} is not JSON`);
  }
}

/** The team a team access token belongs to (`GET /token_details`); fails for any other kind of token. */
export async function teamOfToken(api: ManagementApi): Promise<number> {
  const purpose = "read which team the token belongs to";
  const answer = await request(api, { method: "GET", path: "/token_details", purpose });
  return (await decode(TeamTokenDetails, answer.json, purpose)).teamId;
}

/** The team's project with this slug, if there is one. */
export async function findProject(api: ManagementApi, input: { readonly team: number; readonly slug: string }): Promise<ConvexProject | undefined> {
  const purpose = `look up project "${input.slug}" in team ${input.team}`;
  const answer = await request(api, { method: "GET", path: `/teams/${input.team}/projects/${encodeURIComponent(input.slug)}`, purpose });
  return answer.status === 404 ? undefined : await decode(Project, answer.json, purpose);
}

/** Creates the project; fails if Convex gave it another slug, since later calls find it by this one. */
export async function createProject(api: ManagementApi, input: { readonly team: number; readonly slug: string }): Promise<ConvexProject> {
  const purpose = `create project "${input.slug}" in team ${input.team}`;
  const answer = await request(api, { method: "POST", path: `/teams/${input.team}/create_project`, body: { projectName: input.slug }, purpose });
  if (answer.status === 404) throw new Error(`Convex has no team ${input.team} for this token`);
  const project = await decode(Project, answer.json, purpose);
  if (project.slug !== input.slug) throw new Error(`Convex created project "${input.slug}" as "${project.slug}" (id ${project.id}); later provisioning would not find it`);
  return project;
}

/** Every cloud deployment of the project, whatever its type. */
async function cloudDeployments(api: ManagementApi, input: { readonly project: ConvexProject }) {
  const purpose = `list the deployments of project "${input.project.slug}"`;
  const listed = await request(api, { method: "GET", path: `/projects/${input.project.id}/list_deployments`, purpose });
  if (listed.status === 404) throw new Error(`Convex has no project ${input.project.id} any more`);
  const deployments = await decode(Schema.Array(ListedDeployment), listed.json, purpose);
  return deployments.filter((deployment) => deployment.kind === "cloud");
}

/** The names of every cloud deployment of the project. */
export const cloudDeploymentNames = async (api: ManagementApi, input: { readonly project: ConvexProject }): Promise<ReadonlyArray<string>> =>
  (await cloudDeployments(api, input)).map(({ name }) => name);

/** The project's cloud production deployment, when it has one. */
export async function findProductionDeployment(api: ManagementApi, input: { readonly project: ConvexProject; readonly url?: string; readonly reference?: string }): Promise<ConvexCloudDeployment | undefined> {
  const cloud = await cloudDeployments(api, input);
  const matches = cloud.filter((deployment) => deployment.deploymentType === "prod" && (input.url === undefined || deployment.deploymentUrl === input.url));
  if (matches.length > 1) throw new Error(`Convex project "${input.project.slug}" has ambiguous production deployments`);
  const existing = matches[0];
  if (existing !== undefined && input.reference !== undefined && existing.reference !== input.reference) {
    throw new Error(`Convex project "${input.project.slug}" has an unexpected production deployment reference`);
  }
  return existing === undefined ? undefined : { name: existing.name, deploymentUrl: existing.deploymentUrl };
}

/** The caller must hold the reservation's sole deployment allocation claim. */
export async function createProductionDeployment(api: ManagementApi, input: {
  readonly project: ConvexProject;
  readonly region: string;
  readonly reference: string;
}): Promise<ConvexCloudDeployment> {
  const createPurpose = `create a production deployment in project "${input.project.slug}"`;
  const created = await request(api, {
    method: "POST",
    path: `/projects/${input.project.id}/create_deployment`,
    // With no default production, Convex's dashboard creates a second one when someone opens the project's Production page.
    body: { type: "prod", reference: input.reference, region: input.region, isDefault: true },
    purpose: createPurpose,
  });
  const deployment = await decode(CloudDeployment, created.json, createPurpose);
  if (deployment.deploymentType !== "prod" || deployment.reference !== input.reference) {
    throw new Error(`Convex returned an unexpected deployment for project "${input.project.slug}"`);
  }
  return { name: deployment.name, deploymentUrl: deployment.deploymentUrl };
}

/** A deploy key for one deployment, expiring on its own after `DEPLOY_KEY_LIFETIME_MS`. */
export async function createDeployKey(api: ManagementApi, input: { readonly deployment: ConvexCloudDeployment; readonly name: string; readonly now: number; readonly mayManageEnvironment: boolean }): Promise<string> {
  const purpose = `create deploy key "${input.name}" for ${input.deployment.name}`;
  const answer = await request(api, {
    method: "POST",
    path: `/deployments/${input.deployment.name}/create_deploy_key`,
    body: {
      name: input.name,
      expiresAt: input.now + DEPLOY_KEY_LIFETIME_MS,
      allowedActions: input.mayManageEnvironment
        ? [...DEPLOY_KEY_ACTIONS, "deployment:env:view", "deployment:env:write"]
        : DEPLOY_KEY_ACTIONS,
    },
    purpose,
  });
  if (answer.status === 404) throw new Error(`Convex has no deployment ${input.deployment.name}`);
  return (await decode(DeployKey, answer.json, purpose)).deployKey;
}
