import { afterAll, beforeAll, expect, test } from "bun:test";
import { ConvexHttpClient } from "convex/browser";
import { makeFunctionReference } from "convex/server";
import { api } from "../convex/_generated/api";
import { SHARED_PIPELINE_WORKFLOW_REF } from "../convex/model/connectorPermissions";
import { convex, generateGithubActionsJwks, initLocalDeployment, startDevServer, stopDevServers, TIMEOUT, type DevServer } from "./support/localBackend";
import { Option } from "effect";
import { firstOf, maybe, present, printedFields } from "./support/calls";

let backend: DevServer;
let key: CryptoKey;
let otherKey: CryptoKey;
const authenticatedUrl = api.organizationBuildPlan.authenticatedUrl;
const authenticatedConnections = api.organizationBuildPlan.authenticatedConnections;
const pipelineSignIn = makeFunctionReference<
  "action",
  Record<string, never>,
  { status: "signedIn"; sessionToken: string; expiresAt: number } | { status: "refused"; reason: string }
>("pipelineSessions:signIn");
const issueConnectorCredentials = makeFunctionReference<
  "action",
  { sessionToken: string; variables: Array<string> },
  { issued: Record<string, string>; refused: Array<{ variable: string; reason: string }> }
>("connectorCredentials:issue");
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

const clientWith = (bearer: string) => {
  const client = new ConvexHttpClient(backend.url);
  client.setAuth(bearer);
  return client;
};
const read = (input: { readonly name: string; readonly token: string }) => clientWith(input.token).query(authenticatedUrl, { name: input.name });
const readConnections = (name: string, bearer: string) => clientWith(bearer).query(authenticatedConnections, { name });

async function token(changes: Record<string, unknown> = {}, signingKey = key) {
  const now = Math.floor(Date.now() / 1000);
  const claims = {
    iss: "https://token.actions.githubusercontent.com",
    aud: "https://api.jive.sh",
    iat: now,
    nbf: now,
    exp: now + 300,
    ...repositoryClaims(acme.repository),
    job_workflow_ref: SHARED_PIPELINE_WORKFLOW_REF,
    ref: "refs/heads/main",
    ref_protected: "false",
    event_name: "push",
    runner_environment: "github-hosted",
    ...changes,
  };
  const encoded = [JSON.stringify({ alg: "RS256", typ: "JWT", kid: "test-key" }), JSON.stringify(claims)]
    .map((part) => Buffer.from(part).toString("base64url"))
    .join(".");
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
    const { organizationId } = printedFields(await convex(["run", "seed:organizationWithRepository", JSON.stringify({ organizationName: name, repository })]));
    await convex(["run", "organizations:recordConvexServer", JSON.stringify({ organizationId, convexServer: { hosting: "managed", team: 4242, url } })]);
  }
}, TIMEOUT);
afterAll(stopDevServers);

test(
  "authenticated build plan reads only the registered organization's existing URL for narrow shared-pipeline CI jobs, without a deploy environment or session",
  async () => {
    const state = () =>
      convex([
        "run",
        "--inline-query",
        'return {sessions: await ctx.db.query("pipelineSessions").withIndex("by_creation_time").take(256), repositories: await ctx.db.query("codeRepositories").withIndex("by_creation_time").take(256), organizations: await ctx.db.query("organizations").withIndex("by_creation_time").take(256)};',
      ]);
    const before = await state();
    expect(await maybe(new ConvexHttpClient(backend.url).query(authenticatedUrl, { name: acme.name }))).toEqual(Option.none());
    for (const event_name of ["push", "workflow_dispatch"]) {
      expect(await present(read({ name: acme.name, token: await token({ event_name }) }))).toBe(acme.url);
      expect(
        await present(
          read({
            name: acme.name,
            token: await token({
              event_name,
              ref: "refs/heads/feature/obs",
              workflow_ref: "acme/organization/.github/workflows/pipeline.yml@refs/heads/feature/obs",
            }),
          }),
        ),
      ).toBe(acme.url);
    }
    const prClaims = {
      event_name: "pull_request",
      ref: "refs/pull/9/merge",
      workflow_ref: "acme/organization/.github/workflows/pipeline.yml@refs/pull/9/merge",
    };
    expect(await present(read({ name: acme.name, token: await token(prClaims) }))).toBe(acme.url);
    expect(await present(read({ name: globex.name, token: await token(repositoryClaims(globex.repository)) }))).toBe(globex.url);
    // Cross-org isolation holds across main, feature branch, and pull_request CI jobs.
    expect(await maybe(read({ name: globex.name, token: await token() }))).toEqual(Option.none());
    expect(await maybe(read({ name: globex.name, token: await token({ ref: "refs/heads/feature/obs" }) }))).toEqual(Option.none());
    expect(await maybe(read({ name: globex.name, token: await token(prClaims) }))).toEqual(Option.none());
    expect(await state()).toBe(before);
  },
  TIMEOUT,
);

test(
  "authenticated build plan rejects invalid signatures, audiences, issuers and expired tokens",
  async () => {
    for (const githubActionsIdToken of [
      "not-a-jwt",
      await token({}, otherKey),
      await token({ aud: "other" }),
      await token({ iss: "https://other.example" }),
      await token({ exp: 1 }),
    ]) {
      // Invalid JWTs are refused by Convex before the query handler can answer null.
      await expect(read({ name: acme.name, token: githubActionsIdToken })).rejects.toThrow();
    }
  },
  TIMEOUT,
);

test(
  "authenticated build plan rejects foreign immutable identities and untrusted workflow, ref, event and runner",
  async () => {
    for (const changes of [
      { repository_id: "foreign" },
      { repository_owner_id: "foreign" },
      { job_workflow_ref: SHARED_PIPELINE_WORKFLOW_REF.replace("main", "other") },
      { job_workflow_ref: "other-org/jive/.github/workflows/reusable-pipeline.yml@refs/heads/main" },
      { job_workflow_ref: "acme/organization/.github/workflows/pipeline.yml@refs/heads/main" },
      { workflow_ref: "acme/organization/.github/workflows/other.yml@refs/heads/main" },
      { workflow_ref: "acme/organization/.github/workflows/other.yml@refs/pull/9/merge", event_name: "pull_request", ref: "refs/pull/9/merge" },
      { ref: "refs/tags/v1.0.0" },
      { ref: "refs/pull/9/merge" },
      { event_name: "pull_request" },
      { event_name: "pull_request", ref: "refs/pull/9/head" },
      { event_name: "pull_request_target" },
      { event_name: "schedule" },
      { runner_environment: "self-hosted" },
    ])
      expect(await maybe(read({ name: acme.name, token: await token(changes) }))).toEqual(Option.none());
  },
  TIMEOUT,
);

test(
  "deploy-only endpoints keep strict main deploy-job checks while authenticatedUrl admits PR and non-main CI jobs",
  async () => {
    const deployment = { environment: "latest" };
    const prClaims = {
      event_name: "pull_request",
      ref: "refs/pull/9/merge",
      workflow_ref: "acme/organization/.github/workflows/pipeline.yml@refs/pull/9/merge",
    };
    const featureClaims = {
      ref: "refs/heads/feature/obs",
      workflow_ref: "acme/organization/.github/workflows/pipeline.yml@refs/heads/feature/obs",
    };
    // Workflow connection catalog still requires a main deploy job with an environment.
    expect(await maybe(readConnections(acme.name, await token(deployment)))).toEqual(Option.some({ url: acme.url, connections: [] }));
    expect(await maybe(new ConvexHttpClient(backend.url).query(authenticatedConnections, { name: acme.name }))).toEqual(Option.none());
    expect(Option.fromNullishOr(await readConnections(acme.name, await token()))).toEqual(Option.none());
    expect(Option.fromNullishOr(await readConnections(acme.name, await token({ ...prClaims, ...deployment })))).toEqual(Option.none());
    expect(Option.fromNullishOr(await readConnections(acme.name, await token({ ...featureClaims, ...deployment })))).toEqual(Option.none());
    expect(Option.fromNullishOr(await readConnections(globex.name, await token(deployment)))).toEqual(Option.none());
    expect(Option.fromNullishOr(await readConnections(acme.name, await token({ ...deployment, repository_owner_id: "foreign" })))).toEqual(Option.none());
    await expect(readConnections(acme.name, await token(deployment, otherKey))).rejects.toThrow();

    // Pipeline sign-in refuses pull_request jobs (even with an environment) and build/audit jobs without an environment.
    const signInWith = async (changes: Record<string, unknown>) => {
      const client = new ConvexHttpClient(backend.url);
      client.setAuth(await token(changes));
      return client.action(pipelineSignIn, {});
    };
    expect(await signInWith({ ...prClaims, ...deployment })).toMatchObject({ status: "refused" });
    expect(await signInWith(featureClaims)).toMatchObject({ status: "refused" });

    // A non-main branch job that signs in with an environment is still refused deploy credentials.
    const featureSession = await signInWith({ ...featureClaims, ...deployment });
    expect(featureSession.status).toBe("signedIn");
    if (featureSession.status === "signedIn") {
      const client = new ConvexHttpClient(backend.url);
      const issued = await client.action(issueConnectorCredentials, { sessionToken: featureSession.sessionToken, variables: ["NPM_TOKEN"] });
      expect(issued.issued).toEqual({});
      expect(issued.refused).toHaveLength(1);
      expect(firstOf(issued.refused).reason).toContain("only a job on the default branch, refs/heads/main, may hold it");
    }
  },
  TIMEOUT,
);
