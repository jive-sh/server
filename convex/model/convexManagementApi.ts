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
const Deployment = Schema.Struct({ name: Schema.String, deploymentType: Schema.String, deploymentUrl: Schema.String, kind: Schema.String });
const DeployKey = Schema.Struct({ deployKey: Schema.String });
const ProjectsPage = Schema.Struct({
  items: Schema.Array(Schema.Struct({ id: Schema.Number, slug: Schema.String, createTime: Schema.Number })),
  pagination: Schema.Struct({ hasMore: Schema.Boolean, nextCursor: Schema.optionalKey(Schema.NullOr(Schema.String)) }),
});
const ListedDeployment = Schema.Struct({ name: Schema.String, kind: Schema.String, deploymentType: Schema.String });
const ListedDeployKey = Schema.Struct({
  name: Schema.String,
  creationTime: Schema.Number,
  lastUsedTime: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  expiresAt: Schema.optionalKey(Schema.NullOr(Schema.Number)),
});

/** How long a minted deploy key lives: long enough for the deploy job that asked to push, then it expires on its own. */
export const DEPLOY_KEY_LIFETIME_MS = 60 * 60 * 1000;
const TeamTokenDetails = Schema.Struct({ type: Schema.Literal("teamToken"), teamId: Schema.Number });

/** What a minted deploy key may do: push code, and run functions after the push, internal ones included. */
const DEPLOY_KEY_ACTIONS = [
  "deployment:deploy",
  "deployment:functions:runInternalQueries",
  "deployment:functions:runInternalMutations",
  "deployment:functions:runInternalActions",
] as const;

const formatIssue = SchemaIssue.makeFormatterDefault();

async function decode<A>(schema: Schema.Codec<A, unknown>, value: unknown, purpose: string): Promise<A> {
  const decoded = await Effect.runPromise(Effect.result(pipe(Schema.decodeUnknownEffect(schema)(value), Effect.mapError((e) => formatIssue(e.issue)))));
  if (Result.isFailure(decoded)) throw new Error(`Convex's answer to ${purpose} is not in the shape Jive reads`);
  return decoded.success;
}

/** One request, answering its status and JSON for a success or a 404; any other status fails naming the call and Convex's reply. */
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
  return { status: response.status, json: text === "" ? null : JSON.parse(text) };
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

/** The project's cloud production deployment, when it has one. */
export async function findProductionDeployment(api: ManagementApi, input: { readonly project: ConvexProject }): Promise<ConvexCloudDeployment | undefined> {
  const purpose = `list the deployments of project "${input.project.slug}"`;
  const listed = await request(api, { method: "GET", path: `/projects/${input.project.id}/list_deployments`, purpose });
  if (listed.status === 404) throw new Error(`Convex has no project ${input.project.id} any more`);
  const deployments = await decode(Schema.Array(Deployment), listed.json, purpose);
  const existing = deployments.find((deployment) => deployment.kind === "cloud" && deployment.deploymentType === "prod");
  return existing === undefined ? undefined : { name: existing.name, deploymentUrl: existing.deploymentUrl };
}

/** The project's cloud production deployment, created in `region` when it has none. */
export async function ensureProductionDeployment(api: ManagementApi, input: {
  readonly project: ConvexProject;
  readonly region: string;
}): Promise<ConvexCloudDeployment> {
  const existing = await findProductionDeployment(api, { project: input.project });
  if (existing !== undefined) return existing;
  const createPurpose = `create a production deployment in project "${input.project.slug}"`;
  const created = await request(api, {
    method: "POST",
    path: `/projects/${input.project.id}/create_deployment`,
    body: { type: "prod", reference: "production", region: input.region },
    purpose: createPurpose,
  });
  const deployment = await decode(Deployment, created.json, createPurpose);
  return { name: deployment.name, deploymentUrl: deployment.deploymentUrl };
}

/** A deploy key for one deployment, expiring on its own after `DEPLOY_KEY_LIFETIME_MS`. */
export async function createDeployKey(api: ManagementApi, input: { readonly deployment: ConvexCloudDeployment; readonly name: string; readonly now: number }): Promise<string> {
  const purpose = `create deploy key "${input.name}" for ${input.deployment.name}`;
  const answer = await request(api, {
    method: "POST",
    path: `/deployments/${input.deployment.name}/create_deploy_key`,
    body: { name: input.name, expiresAt: input.now + DEPLOY_KEY_LIFETIME_MS, allowedActions: DEPLOY_KEY_ACTIONS },
    purpose,
  });
  if (answer.status === 404) throw new Error(`Convex has no deployment ${input.deployment.name}`);
  return (await decode(DeployKey, answer.json, purpose)).deployKey;
}

/** Every project of the team, with when it was created. */
export async function listProjects(api: ManagementApi, input: { readonly team: number }) {
  const purpose = `list the projects of team ${input.team}`;
  const projects: Array<{ readonly id: number; readonly slug: string; readonly createTime: number }> = [];
  let cursor = "";
  while (true) {
    const answer = await request(api, { method: "GET", path: `/teams/${input.team}/projects${cursor}`, purpose });
    const page = await decode(ProjectsPage, answer.json, purpose);
    projects.push(...page.items);
    const next = page.pagination.nextCursor;
    if (!page.pagination.hasMore) return projects;
    // More to come and nowhere to read it from: never taken for the whole list.
    if (next === undefined || next === null) throw new Error(`Convex's answer to ${purpose} says there is more, but not where`);
    cursor = `?cursor=${encodeURIComponent(next)}`;
  }
}

/** Every cloud deployment of a project. */
export async function listCloudDeployments(api: ManagementApi, input: { readonly projectId: number }) {
  const purpose = `list the deployments of project ${input.projectId}`;
  const answer = await request(api, { method: "GET", path: `/projects/${input.projectId}/list_deployments`, purpose });
  return (await decode(Schema.Array(ListedDeployment), answer.json, purpose)).filter(({ kind }) => kind === "cloud");
}

/** A deployment's deploy keys: their names and times, never their values, which Convex doesn't return. */
export async function listDeployKeys(api: ManagementApi, input: { readonly deploymentName: string }) {
  const purpose = `list the deploy keys of ${input.deploymentName}`;
  const answer = await request(api, { method: "GET", path: `/deployments/${input.deploymentName}/list_deploy_keys`, purpose });
  return await decode(Schema.Array(ListedDeployKey), answer.json, purpose);
}

/** Revokes a deploy key by its name, which is unique on its deployment. */
export async function deleteDeployKey(api: ManagementApi, input: { readonly deploymentName: string; readonly name: string }): Promise<void> {
  const purpose = `revoke deploy key "${input.name}" of ${input.deploymentName}`;
  const answer = await request(api, { method: "POST", path: `/deployments/${input.deploymentName}/delete_deploy_key`, body: { id: input.name }, purpose });
  if (answer.status === 404) throw new Error(`Convex did not ${purpose}: it found none`);
}
