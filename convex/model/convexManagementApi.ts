import { Array as Arr, Option, Result, Schema } from "effect";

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
const CloudDeployment = Schema.Struct({
  name: Schema.String,
  deploymentType: Schema.String,
  deploymentUrl: Schema.String,
  kind: Schema.Literal("cloud"),
  reference: Schema.OptionFromOptionalKey(Schema.String),
});
const ListedDeployment = Schema.Union([CloudDeployment, Schema.Struct({ kind: Schema.Literal("local") })]);
const DeployKey = Schema.Struct({ deployKey: Schema.String });
/** How long a deploy job's temporary key lives. */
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

interface Answer {
  readonly status: number;
  /** None for an empty reply. */
  readonly maybeJson: Option.Option<unknown>;
}

function decode<A>(schema: Schema.Codec<A, unknown>, answer: Answer, purpose: string): A {
  const maybeDecoded = Option.flatMap(answer.maybeJson, Schema.decodeUnknownOption(schema));
  return Option.getOrThrowWith(maybeDecoded, () => new Error(`Convex's answer to ${purpose} is not in the shape Jive reads`));
}

/** One request, answering its status and JSON for a success or a 404; any other status fails naming the call and the status, never Convex's reply, since a deploy log is public. */
async function request(
  api: ManagementApi,
  input: {
    readonly method: "GET" | "POST";
    readonly path: string;
    readonly maybeBody: Option.Option<object>;
    readonly purpose: string;
  },
): Promise<Answer> {
  const response = await fetch(`${api.url}${input.path}`, {
    method: input.method,
    headers: { authorization: `Bearer ${api.token}`, ...(Option.isNone(input.maybeBody) ? {} : { "content-type": "application/json" }) },
    ...Option.match(input.maybeBody, { onNone: () => ({}), onSome: (body) => ({ body: JSON.stringify(body) }) }),
  });
  const text = await response.text();
  if (!response.ok && response.status !== 404) {
    throw new Error(`Convex refused to ${input.purpose}: HTTP ${response.status}`);
  }
  if (text === "") return { status: response.status, maybeJson: Option.none() };
  const parsed = Schema.decodeUnknownResult(Schema.fromJsonString(Schema.Unknown))(text);
  // Not the parser's own error, which repeats part of the reply.
  if (Result.isFailure(parsed)) throw new Error(`Convex's answer to ${input.purpose} is not JSON`);
  return { status: response.status, maybeJson: Option.some(parsed.success) };
}

const get = (api: ManagementApi, input: { readonly path: string; readonly purpose: string }): Promise<Answer> =>
  request(api, { method: "GET", maybeBody: Option.none(), ...input });
const post = (api: ManagementApi, { body, ...input }: { readonly path: string; readonly body: object; readonly purpose: string }): Promise<Answer> =>
  request(api, { method: "POST", maybeBody: Option.some(body), ...input });

/** The team a team access token belongs to (`GET /token_details`); fails for any other kind of token. */
export async function teamOfToken(api: ManagementApi): Promise<number> {
  const purpose = "read which team the token belongs to";
  return decode(TeamTokenDetails, await get(api, { path: "/token_details", purpose }), purpose).teamId;
}

/** The team's project with this slug, if there is one. */
export async function projectWithSlug(api: ManagementApi, input: { readonly team: number; readonly slug: string }): Promise<Option.Option<ConvexProject>> {
  const purpose = `look up project "${input.slug}" in team ${input.team}`;
  const answer = await get(api, { path: `/teams/${input.team}/projects/${encodeURIComponent(input.slug)}`, purpose });
  return answer.status === 404 ? Option.none() : Option.some(decode(Project, answer, purpose));
}

/** Creates the project; fails if Convex gave it another slug, since later calls find it by this one. */
export async function createProject(api: ManagementApi, input: { readonly team: number; readonly slug: string }): Promise<ConvexProject> {
  const purpose = `create project "${input.slug}" in team ${input.team}`;
  const answer = await post(api, { path: `/teams/${input.team}/create_project`, body: { projectName: input.slug }, purpose });
  if (answer.status === 404) throw new Error(`Convex has no team ${input.team} for this token`);
  const project = decode(Project, answer, purpose);
  if (project.slug !== input.slug)
    throw new Error(`Convex created project "${input.slug}" as "${project.slug}" (id ${project.id}); later provisioning would not find it`);
  return project;
}

/** Every cloud deployment of the project, whatever its type. */
async function cloudDeployments(api: ManagementApi, input: { readonly project: ConvexProject }) {
  const purpose = `list the deployments of project "${input.project.slug}"`;
  const listed = await get(api, { path: `/projects/${input.project.id}/list_deployments`, purpose });
  if (listed.status === 404) throw new Error(`Convex has no project ${input.project.id} any more`);
  const deployments = decode(Schema.Array(ListedDeployment), listed, purpose);
  return deployments.filter((deployment) => deployment.kind === "cloud");
}

/** The names of every cloud deployment of the project. */
export const cloudDeploymentNames = async (api: ManagementApi, input: { readonly project: ConvexProject }): Promise<ReadonlyArray<string>> =>
  (await cloudDeployments(api, input)).map(({ name }) => name);

/** The project's cloud production deployment, when it has one. */
export async function productionDeploymentOf(
  api: ManagementApi,
  input: {
    readonly project: ConvexProject;
    /** The address it must have, which tells it from another production deployment. */
    readonly maybeUrl: Option.Option<string>;
    /** The reference it must have: one with another stops the call. */
    readonly maybeReference: Option.Option<string>;
  },
): Promise<Option.Option<ConvexCloudDeployment>> {
  const isAsked = (url: string) => Option.isNone(input.maybeUrl) || input.maybeUrl.value === url;
  const matches = (await cloudDeployments(api, input)).filter(({ deploymentType, deploymentUrl }) => deploymentType === "prod" && isAsked(deploymentUrl));
  if (matches.length > 1) throw new Error(`Convex project "${input.project.slug}" has ambiguous production deployments`);
  return Option.map(Arr.head(matches), ({ name, deploymentUrl, reference }) => {
    if (Option.exists(input.maybeReference, (expected) => !Option.contains(reference, expected))) {
      throw new Error(`Convex project "${input.project.slug}" has an unexpected production deployment reference`);
    }
    return { name, deploymentUrl };
  });
}

/** The caller must hold the reservation's sole deployment allocation claim. */
export async function createProductionDeployment(
  api: ManagementApi,
  input: {
    readonly project: ConvexProject;
    readonly region: string;
    readonly reference: string;
  },
): Promise<ConvexCloudDeployment> {
  const purpose = `create a production deployment in project "${input.project.slug}"`;
  const created = await post(api, {
    path: `/projects/${input.project.id}/create_deployment`,
    // With no default production, Convex's dashboard creates a second one when someone opens the project's Production page.
    body: { type: "prod", reference: input.reference, region: input.region, isDefault: true },
    purpose,
  });
  const deployment = decode(CloudDeployment, created, purpose);
  if (deployment.deploymentType !== "prod" || !Option.contains(deployment.reference, input.reference)) {
    throw new Error(`Convex returned an unexpected deployment for project "${input.project.slug}"`);
  }
  return { name: deployment.name, deploymentUrl: deployment.deploymentUrl };
}

/** Only a connection sealed on the organization's own server needs a key that outlives the deploy job. */
export async function createDeployKey(
  api: ManagementApi,
  input: { readonly deployment: ConvexCloudDeployment; readonly name: string } & (
    { readonly purpose: "selfConnection" } | { readonly purpose: "deploy"; readonly now: number; readonly mayManageEnvironment: boolean }
  ),
): Promise<string> {
  const purpose = `create deploy key "${input.name}" for ${input.deployment.name}`;
  const policy =
    input.purpose === "selfConnection"
      ? { allowedActions: [...DEPLOY_KEY_ACTIONS, "deployment:env:view", "deployment:usage:view"] }
      : {
          expiresAt: input.now + DEPLOY_KEY_LIFETIME_MS,
          allowedActions: input.mayManageEnvironment ? [...DEPLOY_KEY_ACTIONS, "deployment:env:view", "deployment:env:write"] : DEPLOY_KEY_ACTIONS,
        };
  const answer = await post(api, {
    path: `/deployments/${input.deployment.name}/create_deploy_key`,
    body: { name: input.name, ...policy },
    purpose,
  });
  if (answer.status === 404) throw new Error(`Convex has no deployment ${input.deployment.name}`);
  return decode(DeployKey, answer, purpose).deployKey;
}
