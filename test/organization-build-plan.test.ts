import { afterAll, beforeAll, expect, test } from "bun:test";
import { ConvexHttpClient } from "convex/browser";
import { makeFunctionReference } from "convex/server";
import { SHARED_PIPELINE_WORKFLOW_REF } from "../convex/model/connectorPermissions";
import { convex, generateGithubActionsJwks, initLocalDeployment, startDevServer, TIMEOUT, type DevServer } from "./support/localBackend";

let backend: DevServer | undefined;
let key: CryptoKey;
let otherKey: CryptoKey;
const authenticatedUrl = makeFunctionReference<"query", { name: string }, string | null>("organizationBuildPlan:authenticatedUrl");
const authenticatedConnections = makeFunctionReference<"query", { name: string }>("organizationBuildPlan:authenticatedConnections");
const acme = {
  name: "build-plan-acme",
  url: "https://configured.convex.cloud",
  repository: { repositoryId: "build-plan-repo", repositoryOwnerId: "build-plan-owner", owner: "acme", name: "organization" },
};
const globex = {
  name: "build-plan-globex",
  url: "https://other-configured.convex.cloud",
  repository: { repositoryId: "build-plan-globex-repo", repositoryOwnerId: "build-plan-globex-owner", owner: "globex", name: "organization" },
};

function repositoryClaims(repository: typeof acme.repository) {
  const slug = `${repository.owner}/${repository.name}`;
  return {
    repository_id: repository.repositoryId,
    repository_owner_id: repository.repositoryOwnerId,
    repository: slug,
    sub: `repo:${slug}:ref:refs/heads/main`,
    workflow_ref: `${slug}/.github/workflows/pipeline.yml@refs/heads/main`,
  };
}

function read(input: { readonly name: string; readonly token?: string }) {
  const client = new ConvexHttpClient(backend!.url);
  if (input.token !== undefined) client.setAuth(input.token);
  return client.query(authenticatedUrl, { name: input.name });
}

function readConnections(name: string, bearer?: string) {
  const client = new ConvexHttpClient(backend!.url);
  if (bearer !== undefined) client.setAuth(bearer);
  return client.query(authenticatedConnections, { name });
}

async function token(changes: Record<string, unknown> = {}, signingKey = key) {
  const now = Math.floor(Date.now() / 1000);
  const claims = {
    iss: "https://token.actions.githubusercontent.com", aud: "https://api.jive.sh",
    iat: now, nbf: now, exp: now + 300, ...repositoryClaims(acme.repository),
    job_workflow_ref: SHARED_PIPELINE_WORKFLOW_REF, ref: "refs/heads/main", ref_protected: "false", event_name: "push", runner_environment: "github-hosted", ...changes,
  };
  const encoded = [JSON.stringify({ alg: "RS256", typ: "JWT", kid: "test-key" }), JSON.stringify(claims)].map((part) => Buffer.from(part).toString("base64url")).join(".");
  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", signingKey, new TextEncoder().encode(encoded));
  return `${encoded}.${Buffer.from(signature).toString("base64url")}`;
}

beforeAll(async () => {
  const trusted = await generateGithubActionsJwks();
  key = trusted.signingKey;
  otherKey = (await generateGithubActionsJwks()).signingKey;
  await initLocalDeployment({ GITHUB_ACTIONS_JWKS: trusted.jwks });
  backend = await startDevServer();
  for (const { name, repository, url } of [acme, globex]) {
    const { organizationId } = JSON.parse(await convex(["run", "seed:organizationWithRepository", JSON.stringify({ organizationName: name, repository })]));
    await convex(["run", "organizations:recordConvexServer", JSON.stringify({ organizationId, convexServer: { hosting: "managed", team: 4242, url } })]);
  }
}, TIMEOUT);
afterAll(async () => { await backend?.stop(); });

test("authenticated build plan reads only the registered organization's existing URL, without a deploy environment or session", async () => {
  const state = () => convex(["run", "--inline-query", 'return {sessions: await ctx.db.query("pipelineSessions").collect(), repositories: await ctx.db.query("codeRepositories").collect(), organizations: await ctx.db.query("organizations").collect()};']);
  const before = await state();
  expect(await read({ name: acme.name })).toBeNull();
  for (const event_name of ["push", "workflow_dispatch"]) {
    expect(await read({ name: acme.name, token: await token({ event_name }) })).toBe(acme.url);
  }
  expect(await read({ name: globex.name, token: await token(repositoryClaims(globex.repository)) })).toBe(globex.url);
  expect(await read({ name: globex.name, token: await token() })).toBeNull();
  expect(await state()).toBe(before);
}, TIMEOUT);

test("authenticated build plan rejects invalid signatures, audiences, issuers and expired tokens", async () => {
  for (const githubActionsIdToken of ["not-a-jwt", await token({}, otherKey), await token({ aud: "other" }), await token({ iss: "https://other.example" }), await token({ exp: 1 })]) {
    // Invalid JWTs are refused by Convex before the query handler can answer null.
    await expect(read({ name: acme.name, token: githubActionsIdToken })).rejects.toThrow();
  }
}, TIMEOUT);

test("authenticated build plan rejects foreign immutable identities and untrusted workflow, ref, event and runner", async () => {
  for (const changes of [
    { repository_id: "foreign" }, { repository_owner_id: "foreign" }, { job_workflow_ref: SHARED_PIPELINE_WORKFLOW_REF.replace("main", "other") },
    { workflow_ref: "acme/organization/.github/workflows/other.yml@refs/heads/main" }, { ref: "refs/heads/other" },
    { event_name: "pull_request" }, { event_name: "pull_request_target" }, { runner_environment: "self-hosted" },
  ]) expect(await read({ name: acme.name, token: await token(changes) })).toBeNull();
}, TIMEOUT);

test("the workflow connection catalog requires a signed deployment job belonging to the requested organization", async () => {
  const deployment = { environment: "latest" };
  expect(await readConnections(acme.name, await token(deployment))).toEqual({ url: acme.url, connections: [] });
  expect(await readConnections(acme.name)).toBeNull();
  expect(await readConnections(acme.name, await token())).toBeNull();
  expect(await readConnections(globex.name, await token(deployment))).toBeNull();
  expect(await readConnections(acme.name, await token({ ...deployment, repository_owner_id: "foreign" }))).toBeNull();
  await expect(readConnections(acme.name, await token(deployment, otherKey))).rejects.toThrow();
}, TIMEOUT);
