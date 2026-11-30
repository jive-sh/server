import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { ConvexHttpClient } from "convex/browser";
import { ConvexError } from "convex/values";
import { api } from "../convex/_generated/api";
import { registerAccount, sessionOfAccountNamed } from "./support/accounts";
import { createSoftwarePasskey } from "./support/softwareAuthenticator";
import { LOCAL_ENV, SERVER_DIR, TEST_CONNECTION_KEY, TIMEOUT, convex, generateGithubActionsJwks, run, initLocalDeployment, startDevServer, type DevServer } from "./support/localBackend";

/**
 * A pipeline signing in (`pipelineSessions:signIn`) and `packages:provision` end to end, inside Convex's runtime:
 * this package pushed to an anonymous local Convex backend (no Convex account), called over Convex's HTTP API as
 * jive-abstract-library calls it, with RS256 tokens shaped like GitHub Actions ID tokens and signed by a key this test
 * generates, whose JWKS the deployment trusts in place of GitHub's
 * (`GITHUB_ACTIONS_JWKS`). The npm connector acts on a fake registry served here, which guards every write with
 * npm's web second-factor challenge, as npm does. Nothing here reaches npm or GitHub.
 */

const ISSUER = "https://token.actions.githubusercontent.com";
const AUDIENCE = "https://api.jive.sh";
const PACKAGE = "@chaine.dance/jive-test-package";
const NPM_TOKEN = "npm-test-token";
/** What the deployment holds as NPM_TOKEN, the token jive-sh's pipelines are handed (`model/registrations.ts`). */
const JIVE_SH_NPM_TOKEN = "jive-sh-npm-test-token";
const REPOSITORY = { repositoryId: "900001", repositoryOwnerId: "900002", owner: "chaine-dance", name: "jive-test-package" };

function base64Url(bytes: Uint8Array | string): string {
  const buffer = typeof bytes === "string" ? Buffer.from(bytes) : Buffer.from(bytes);
  return buffer.toString("base64url");
}

/** The page npm names when it wants a person to answer its second factor, as the fake registry names it. */
const SECOND_FACTOR_PAGE = "https://www.npmjs.com/auth/cli/approve-1";

const npm = {
  packages: new Map<string, { maintainers: Array<string>; publishedBy: Array<string> }>(),
  publishes: [] as Array<string>,
  trust: [] as Array<{ id: string; type: string; claims: any }>,
  trustRequests: 0,
  oneTimePasswords: [] as Array<string>,
};

/** Convex's Management API as the fake serves it: Jive's team and its token, its projects, deployments and minted keys. */
const CONVEX_TEAM = 4242;
const CONVEX_TEAM_TOKEN = "convex-team-test-token";
const TEAM_OF_TOKEN = new Map([[CONVEX_TEAM_TOKEN, CONVEX_TEAM]]);
const convexCloud = {
  projects: [] as Array<{ id: number; slug: string; team: number }>,
  deployments: [] as Array<{ projectId: number; name: string; deploymentType: string; deploymentUrl: string; kind: string }>,
  deployKeys: [] as Array<{ deployment: string; name: string; expiresAt: number | undefined; allowedActions: Array<string> }>,
  unauthorized: 0,
};
/** What the fake answers the evidence step, when a test plants something for it to find. */
let evidencePlanted: {
  readonly projects: ReadonlyArray<{ id: number; slug: string; createTime: number }>;
  readonly keys: ReadonlyArray<{ project: number; name: string; creationTime: number; lastUsedTime: number | null }>;
  readonly audit: ReadonlyArray<{ action: string }>;
  readonly cutShort?: boolean;
} | undefined;
/** Each deployment asked for its usage, by name. */
const usageRequests: Array<string> = [];
let managementApi: ReturnType<typeof Bun.serve>;

let signingKey: CryptoKey;
let otherSigningKey: CryptoKey;
let registry: ReturnType<typeof Bun.serve>;
let devServer: DevServer | undefined;
let convexUrl: string;

async function idToken(claims: Record<string, unknown>, key = signingKey): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: "RS256", typ: "JWT", kid: "test-key" };
  const payload = {
    iss: ISSUER,
    aud: AUDIENCE,
    sub: `repo:${REPOSITORY.owner}/${REPOSITORY.name}:environment:latest`,
    iat: now,
    nbf: now,
    exp: now + 300,
    repository_id: REPOSITORY.repositoryId,
    repository_owner_id: REPOSITORY.repositoryOwnerId,
    repository: `${REPOSITORY.owner}/${REPOSITORY.name}`,
    workflow_ref: `${REPOSITORY.owner}/${REPOSITORY.name}/.github/workflows/pipeline.yml@refs/heads/main`,
    job_workflow_ref: "jive-sh/jive/.github/workflows/reusable-pipeline.yml@refs/heads/main",
    event_name: "push",
    ref: "refs/heads/main",
    ref_protected: "true",
    runner_environment: "github-hosted",
    environment: "latest",
    ...claims,
  };
  const signingInput = `${base64Url(JSON.stringify(header))}.${base64Url(JSON.stringify(payload))}`;
  const signature = new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(signingInput)));
  return `${signingInput}.${base64Url(signature)}`;
}

/** One function over Convex's HTTP API, with `bearer` as the Authorization token when given. */
async function callAction(path: string, args: Record<string, unknown>, bearer?: string): Promise<any> {
  const response = await fetch(`${convexUrl}/api/action`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(bearer === undefined ? {} : { authorization: `Bearer ${bearer}` }) },
    body: JSON.stringify({ path, args, format: "json" }),
  });
  return { httpStatus: response.status, body: await response.json().catch(() => null) };
}

/** Signs the job in with its ID token as the bearer, as jive-abstract-library does. */
const signIn = (maybeIdToken: string | undefined) => callAction("pipelineSessions:signIn", {}, maybeIdToken);

/** The session token of a deploy job whose ID token carries `claims` over the defaults. */
async function signedIn(claims: Record<string, unknown>): Promise<string> {
  const { body } = await signIn(await idToken(claims));
  expect(body).toMatchObject({ status: "success", value: { status: "signedIn" } });
  return body.value.sessionToken;
}

const KIND = "connector-package-registry";

/** `provision` by its bare path, the default export of convex/provision.ts, as the jive CLI calls it. */
const provision = (sessionToken: string, input: { kind?: string; instance?: unknown } = {}) =>
  callAction("provision", { sessionToken, kind: input.kind ?? KIND, instance: input.instance ?? { packageName: PACKAGE } });

/** `packages:provision`, which jive-abstract-library 0.8.0 calls until it moves to the CLI. */
const packagesProvision = (sessionToken: string) => callAction("packages:provision", { sessionToken, registry: "npm", packageName: PACKAGE });

/** The registered repository's organization uses the npm connector for packages. */
const configureNpm = (organizationName: string) => convex(["run", "seed:resourceImplementation", JSON.stringify({
  organizationName, kind: KIND, implementation: "jive-resource-connector-package-registry-npm",
})]);

beforeAll(async () => {
  const trusted = await generateGithubActionsJwks();
  signingKey = trusted.signingKey;
  otherSigningKey = (await generateGithubActionsJwks()).signingKey;

  registry = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const authorized = request.headers.get("authorization") === `Bearer ${NPM_TOKEN}`;
      const otp = request.headers.get("npm-otp");
      if (otp !== null) npm.oneTimePasswords.push(otp);
      // npm's answer to a write sent with `npm-auth-type: web` and no one-time password: its page for a person.
      const challenge = () => Response.json(
        { authUrl: SECOND_FACTOR_PAGE, doneUrl: "https://registry.npmjs.org/-/v1/done?authId=1" },
        { status: 401, headers: { "www-authenticate": "OTP" } },
      );
      if (url.pathname === "/-/whoami") return authorized ? Response.json({ username: "jive-test-account" }) : new Response("no", { status: 401 });
      const trust = url.pathname.match(/^\/-\/package\/([^/]+)\/trust(?:\/([^/]+))?$/);
      if (trust !== null) {
        if (!authorized) return new Response("no", { status: 401 });
        if (request.method === "GET") return Response.json(npm.trust);
        if (otp === null) return challenge();
        if (request.method === "DELETE") {
          npm.trust = npm.trust.filter((config) => config.id !== decodeURIComponent(trust[2]!));
          return new Response(null, { status: 204 });
        }
        npm.trustRequests += 1;
        const [config] = (await request.json()) as Array<any>;
        npm.trust.push({ id: `trust-${npm.trustRequests}`, type: config.type, claims: config.claims });
        return Response.json([config]);
      }
      const name = decodeURIComponent(url.pathname.slice(1));
      if (request.method === "GET") {
        const record = npm.packages.get(name);
        if (record === undefined) return Response.json({ error: "Not found" }, { status: 404 });
        const versions = Object.fromEntries(record.publishedBy.map((oidcConfigId, index) => [
          `0.0.${index + 1}`,
          { _npmUser: { name: "GitHub Actions", trustedPublisher: { oidcConfigId } } },
        ]));
        return Response.json({ name, maintainers: record.maintainers.map((maintainer) => ({ name: maintainer })), versions });
      }
      if (request.method === "PUT") {
        if (!authorized) return new Response("no", { status: 401 });
        if (otp === null) return challenge();
        npm.publishes.push(name);
        npm.packages.set(name, { maintainers: ["jive-test-account"], publishedBy: [] });
        return Response.json({ ok: true });
      }
      return new Response("Not found", { status: 404 });
    },
  });

  managementApi = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      // A deployment created here lives on this fake too, at /deployment/<name>, and reports its usage with a team token.
      const usagePath = new URL(request.url).pathname.match(/^\/deployment\/([^/]+)\/api\/v1\/get_current_usage$/);
      if (usagePath !== null) {
        usageRequests.push(usagePath[1]!);
        if (usagePath[1]!.startsWith("broken")) return new Response("internal detail", { status: 500 });
        if (request.headers.get("authorization") !== `Convex ${CONVEX_TEAM_TOKEN}`) return new Response("unauthorized", { status: 401 });
        return Response.json({ seedStatus: "complete", metrics: {
          functionCalls: { unit: "calls", usage: { current_day: 12, current_month: 340 } },
          databaseStorage: { unit: "GB", usage: { current_day: 0.01, current_month: 0.02 } },
          aiGatewaySpend: { unit: "dollars", usage: { current_day: 0.5, current_month: 1.25 } },
        } });
      }
      if (evidencePlanted !== undefined) {
        const url = new URL(request.url);
        const page = (items: ReadonlyArray<unknown>) => {
          if (evidencePlanted!.cutShort === true) return Response.json({ items, pagination: { hasMore: true } });
          const from = Number(url.searchParams.get("cursor") ?? "0");
          return Response.json({ items: items.slice(from, from + 1), pagination: { hasMore: from + 1 < items.length, nextCursor: String(from + 1) } });
        };
        if (url.pathname === `/teams/${CONVEX_TEAM}/projects`) return page(evidencePlanted.projects);
        if (url.pathname === `/teams/${CONVEX_TEAM}/list_audit_log_events`) return page(evidencePlanted.audit);
        const deployments = url.pathname.match(/^\/projects\/(\d+)\/list_deployments$/);
        if (deployments !== null) return Response.json([{ kind: "cloud", name: `d-${deployments[1]}`, deploymentUrl: `https://d-${deployments[1]}.convex.cloud` }]);
        const keys = url.pathname.match(/^\/deployments\/d-(\d+)\/list_deploy_keys$/);
        if (keys !== null) return Response.json(evidencePlanted.keys.filter(({ project }) => project === Number(keys[1])));
      }
      const team = TEAM_OF_TOKEN.get((request.headers.get("authorization") ?? "").replace(/^Bearer /, ""));
      if (team === undefined) {
        convexCloud.unauthorized += 1;
        return new Response("unauthorized", { status: 401 });
      }
      const path = new URL(request.url).pathname;
      const body = request.method === "POST" ? await request.json() as any : undefined;
      if (path === "/token_details") return Response.json({ type: "teamToken", teamId: team, id: 1, name: "test", createTime: 0 });
      const project = path.match(/^\/teams\/(\d+)\/projects\/([^/]+)$/);
      if (project !== null) {
        const found = Number(project[1]) === team ? convexCloud.projects.find((candidate) => candidate.team === team && candidate.slug === decodeURIComponent(project[2]!)) : undefined;
        return found === undefined ? Response.json({ code: "ProjectNotFound" }, { status: 404 }) : Response.json({ id: found.id, slug: found.slug, teamId: team });
      }
      if (path === `/teams/${team}/create_project`) {
        const created = { id: convexCloud.projects.length + 1, slug: body.projectName as string, team };
        convexCloud.projects.push(created);
        return Response.json({ id: created.id, slug: created.slug, projectId: created.id });
      }
      const deployments = path.match(/^\/projects\/(\d+)\/(list_deployments|create_deployment)$/);
      if (deployments !== null) {
        const projectId = Number(deployments[1]);
        if (deployments[2] === "list_deployments") return Response.json(convexCloud.deployments.filter((d) => d.projectId === projectId));
        const name = `happy-otter-${100 + convexCloud.deployments.length}`;
        const created = { projectId, name, deploymentType: body.type as string, deploymentUrl: `http://127.0.0.1:${managementApi.port}/deployment/${name}`, kind: "cloud", reference: body.reference, region: body.region };
        convexCloud.deployments.push(created);
        return Response.json(created);
      }
      const deployKey = path.match(/^\/deployments\/([^/]+)\/create_deploy_key$/);
      if (deployKey !== null) {
        convexCloud.deployKeys.push({ deployment: deployKey[1]!, name: body.name, expiresAt: body.expiresAt, allowedActions: body.allowedActions });
        return Response.json({ deployKey: `prod:${deployKey[1]}|key-${convexCloud.deployKeys.length}` });
      }
      return new Response("Not found", { status: 404 });
    },
  });

  await initLocalDeployment({ GITHUB_ACTIONS_JWKS: trusted.jwks, WEBSITE_DOMAIN: "jive.sh", CONNECTION_KEY: TEST_CONNECTION_KEY, NPM_REGISTRY_URL: `http://127.0.0.1:${registry.port}`,
    CONVEX_MANAGEMENT_API_URL: `http://127.0.0.1:${managementApi.port}`, CONVEX_TEAM_ACCESS_TOKEN: CONVEX_TEAM_TOKEN, CONVEX_TEAM_ID: String(CONVEX_TEAM), NPM_TOKEN: JIVE_SH_NPM_TOKEN });

  devServer = await startDevServer();
  convexUrl = devServer.url;

  const seeded = JSON.parse(await convex(["run", "seed:organizationWithRepository", JSON.stringify({ organizationName: "jive-test", repository: REPOSITORY })]));
  expect(seeded.organizationId).toBeString();
  await configureNpm("jive-test");

  // Connected the way a person does: `bun run connect-npm`, its hidden answer piped in, checking the token
  // against the fake registry's /-/whoami.
  const connect = Bun.spawn(["bun", "run", "connect-npm", "--", "--organization", "jive-test", "--npm-registry", `http://127.0.0.1:${registry.port}`], {
    cwd: SERVER_DIR, env: LOCAL_ENV, stdin: "pipe", stdout: "pipe", stderr: "pipe",
  });
  connect.stdin.write(`${NPM_TOKEN}\n`);
  connect.stdin.end();
  const [connectOut, connectErr, connectExit] = await Promise.all([new Response(connect.stdout).text(), new Response(connect.stderr).text(), connect.exited]);
  expect(connectExit, connectErr).toBe(0);
  expect(`${connectOut}${connectErr}`).toContain("The token belongs to npm user jive-test-account");
  expect(`${connectOut}${connectErr}`).not.toContain(NPM_TOKEN);
  expect(npm.oneTimePasswords).toEqual([]);
}, TIMEOUT);

afterAll(async () => {
  await devServer?.stop();
  registry?.stop(true);
  managementApi?.stop(true);
});

describe("signing a pipeline in", () => {
  test("a call without an ID token is refused", async () => {
    expect(await signIn(undefined)).toMatchObject({ body: { status: "success", value: { status: "refused", reason: expect.stringContaining("no GitHub Actions ID token") } } });
  }, TIMEOUT);

  test("a token for another audience, or signed by a key the deployment does not trust, is rejected by Convex", async () => {
    for (const token of [await idToken({ aud: "https://example.com" }), await idToken({}, otherSigningKey)]) {
      const { body } = await signIn(token);
      expect(body?.status === "success").toBe(false);
    }
  }, TIMEOUT);

  test("a job of a repository nobody registered is refused", async () => {
    expect(await signIn(await idToken({ repository_id: "1" })))
      .toMatchObject({ body: { value: { status: "refused", reason: expect.stringContaining("is not a code repository registered with Jive") } } });
  }, TIMEOUT);

  test("a pull request's job, or a job outside a deploy environment, is refused", async () => {
    expect(await signIn(await idToken({ event_name: "pull_request" })))
      .toMatchObject({ body: { value: { status: "refused", reason: expect.stringContaining("pull_request") } } });
    expect(await signIn(await idToken({ environment: undefined })))
      .toMatchObject({ body: { value: { status: "refused", reason: expect.stringContaining("no GitHub Actions environment") } } });
  }, TIMEOUT);

  test("a deploy job of the registered repository gets a session token for an hour, stored only as its hash, deleted when it expires", async () => {
    const before = Date.now();
    const { body } = await signIn(await idToken({}));
    // Read before toMatchObject: Bun's writes an asymmetric matcher into the object it checks.
    const { sessionToken, expiresAt } = body.value;
    expect(body).toMatchObject({ status: "success", value: { status: "signedIn" } });
    expect(sessionToken).toMatch(/^jive_[A-Za-z0-9_-]{43}$/);
    expect(expiresAt - before).toBeGreaterThan(59 * 60 * 1000);
    expect(expiresAt - Date.now()).toBeLessThanOrEqual(60 * 60 * 1000);

    const stored = await convex(["run", "--inline-query", `return await ctx.db.query("pipelineSessions").collect()`]);
    expect(stored).toContain("tokenHash");
    expect(stored).not.toContain(sessionToken);
    const scheduled = await convex(["run", "--inline-query", `return (await ctx.db.system.query("_scheduled_functions").collect()).filter((job) => job.name.startsWith("pipelineSessions"))`]);
    expect(scheduled).toContain(`"scheduledTime": ${expiresAt}`);
  }, TIMEOUT);

  test("provisioning refuses a made-up token, a person's session, and a pipeline session once it is deleted", async () => {
    const noSession = () => ({ body: { value: { status: "refused", reason: "the session token opens no live session; sign the deploy job in with `jive login --cicd`" } } });
    expect(await provision("jive_not-a-token")).toMatchObject(noSession());

    const person = await registerAccount(new ConvexHttpClient(convexUrl), await createSoftwarePasskey("jive.sh"));
    expect(await provision(person.sessionToken)).toMatchObject({ body: { value: { status: "refused", reason: expect.stringContaining("a person's session cannot provision") } } });

    const sessionToken = await signedIn({});
    const rows = JSON.parse(await convex(["run", "--inline-query", `return (await ctx.db.query("pipelineSessions").collect()).map((row) => row._id)`]));
    for (const id of rows) await convex(["run", "pipelineSessions:deleteSession", JSON.stringify({ id })]);
    expect(await provision(sessionToken)).toMatchObject(noSession());
  }, TIMEOUT);

  test("a pipeline's session token opens no person's session", async () => {
    const client = new ConvexHttpClient(convexUrl);
    const refused = await client.query(api.ssh.publicKey, { sessionToken: await signedIn({}) }).then(() => undefined, (cause: unknown) => cause);
    expect(refused).toBeInstanceOf(ConvexError);
    expect(String((refused as ConvexError<string>).data)).toContain("no live session");
  }, TIMEOUT);
});

describe("provisioning", () => {
  test("a new package answers personNeeded with only npm's second-factor page, publishing nothing", async () => {
    expect(await provision(await signedIn({}))).toEqual({ httpStatus: 200, body: expect.objectContaining({ status: "success", value: {
      status: "personNeeded",
      reason: `npm asks for its security key to publish ${PACKAGE}'s placeholder`,
      url: SECOND_FACTOR_PAGE,
    } }) });
    expect(npm.publishes).toEqual([]);
    expect(npm.oneTimePasswords).toEqual([]);
  }, TIMEOUT);

  test("packages:provision answers the same as refused, naming npm's page", async () => {
    expect((await packagesProvision(await signedIn({}))).body.value).toEqual({
      status: "refused",
      reason: `npm asks for its security key to publish ${PACKAGE}'s placeholder: ${SECOND_FACTOR_PAGE}`,
    });
  }, TIMEOUT);

  test("a package the account maintains, whose publisher for pipeline.yml and the environment has published, is ready with no write to npm, with the same instanceId every time", async () => {
    npm.packages.set(PACKAGE, { maintainers: ["jive-test-account"], publishedBy: ["trust-1"] });
    npm.trust = [{
      id: "trust-1",
      type: "github",
      claims: { repository: "chaine-dance/jive-test-package", workflow_ref: { file: "pipeline.yml" }, environment: "latest" },
    }];
    const first = (await provision(await signedIn({}))).body.value;
    expect(first.status).toBe("ready");
    expect(first.instanceId).toBeString();
    expect(first.instance).toEqual({ packageName: PACKAGE });
    expect((await provision(await signedIn({}))).body.value).toEqual(first);
    expect(await packagesProvision(await signedIn({}))).toMatchObject({ body: { value: { status: "ready" } } });
    expect(npm.publishes).toEqual([]);
    expect(npm.trustRequests).toBe(0);
    expect(npm.oneTimePasswords).toEqual([]);
  }, TIMEOUT);

  test("another deploy job's claim answers inProgress, and the package provisions once it is released", async () => {
    await convex(["run", "--component", "packageRegistryNpm", "resource:claim", JSON.stringify({ packageName: PACKAGE, holder: "another-job" })]);
    expect((await provision(await signedIn({}))).body.value).toEqual({ status: "inProgress", retryAfterSeconds: 10 });
    expect(await packagesProvision(await signedIn({}))).toMatchObject({ body: { value: { status: "inProgress" } } });
    await convex(["run", "--component", "packageRegistryNpm", "resource:release", JSON.stringify({ packageName: PACKAGE, holder: "another-job" })]);
    expect(await provision(await signedIn({}))).toMatchObject({ body: { value: { status: "ready" } } });
  }, TIMEOUT);

  test("another repository asking for the same package name is refused", async () => {
    await convex(["run", "seed:organizationWithRepository", JSON.stringify({
      organizationName: "jive-test",
      repository: { repositoryId: "900003", repositoryOwnerId: REPOSITORY.repositoryOwnerId, owner: "chaine-dance", name: "impostor" },
    })]);
    expect((await provision(await signedIn({ repository_id: "900003", repository: "chaine-dance/impostor" }))).body.value)
      .toEqual({ status: "refused", reason: `${PACKAGE} is provisioned for another code repository` });
  }, TIMEOUT);

  test("a job on an unprotected branch signs in but may not provision", async () => {
    expect((await provision(await signedIn({ ref_protected: "false" }))).body.value)
      .toEqual({ status: "refused", reason: "the job runs on refs/heads/main, an unprotected branch or tag; protect it on GitHub to let it provision" });
  }, TIMEOUT);

  test("an unknown kind, or an instance that isn't { packageName }, is refused", async () => {
    const sessionToken = await signedIn({});
    expect((await provision(sessionToken, { kind: "connector-chat" })).body.value)
      .toEqual({ status: "refused", reason: "\"connector-chat\" is not a resource kind Jive knows; it knows connector-package-registry, convex-deployment" });
    expect((await provision(sessionToken, { instance: { name: PACKAGE } })).body.value)
      .toMatchObject({ status: "refused", reason: expect.stringContaining("a connector-package-registry instance is { packageName }") });
  }, TIMEOUT);

  test("an organization with no implementation configured for the kind is refused, then one with no npm connection", async () => {
    // A new organization each run: the local deployment keeps what earlier runs configured.
    const stamp = Date.now();
    const organizationName = `other-org-${stamp}`;
    const other = { repositoryId: `${stamp}1`, repositoryOwnerId: `${stamp}2`, owner: organizationName, name: "app" };
    await convex(["run", "seed:organizationWithRepository", JSON.stringify({ organizationName, repository: other })]);
    const otherJob = { repository_id: other.repositoryId, repository_owner_id: other.repositoryOwnerId, repository: `${organizationName}/app` };
    expect((await provision(await signedIn(otherJob))).body.value)
      .toEqual({ status: "refused", reason: `the organization ${organizationName} has no implementation configured for connector-package-registry` });
    await configureNpm(organizationName);
    expect((await provision(await signedIn(otherJob))).body.value)
      .toEqual({ status: "refused", reason: `the organization ${organizationName} has not connected an npm account to Jive` });
  }, TIMEOUT);

  test("an implementation that isn't installed, or a kind that doesn't exist, cannot be configured", async () => {
    const configure = (kind: string, implementation: string) => run(["bunx", "convex", "run", "seed:resourceImplementation", JSON.stringify({ organizationName: "jive-test", kind, implementation })]);
    expect((await configure(KIND, "jive-resource-connector-package-registry-jsr")).stderr).toContain("is not an installed implementation of connector-package-registry");
    expect((await configure("connector-chat", "jive-resource-connector-chat-slack")).stderr).toContain("is not a resource kind this server knows");
  }, TIMEOUT);

  test("a connection request is spent by its first use", async () => {
    const { requestId } = JSON.parse(await convex(["run", "connections:openNpmConnectionRequest", JSON.stringify({ organizationName: "jive-test" })]));
    const complete = () => fetch(`${convexUrl}/api/action`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: "connections:completeNpmConnection", args: { requestId, token: NPM_TOKEN }, format: "json" }),
    }).then((response) => response.json());
    expect(await complete()).toMatchObject({ status: "success" });
    expect(await complete()).toMatchObject({ status: "error", errorMessage: expect.stringContaining("unknown, already used or expired") });
  }, TIMEOUT);

  test("the npm token is stored sealed in accountKeys, never in the clear", async () => {
    const stored = await convex(["run", "--component", "accountKeys", "--inline-query", `return await ctx.db.query("npmConnections").collect()`]);
    expect(stored).toContain("sealedToken");
    expect(stored).not.toContain(NPM_TOKEN);
  }, TIMEOUT);
});

/** `run`, under a name the next describe doesn't shadow with its run id. */
const run_ = run;

describe("organizations and their Convex servers", () => {
  const KIND_CONVEX = "convex-deployment";
  const run = Date.now().toString(36);
  const provisionServer = (sessionToken: string, name: string) => provision(sessionToken, { kind: KIND_CONVEX, instance: { name } });
  const createOrganization = (sessionToken: string, name: string, convexServer: unknown) =>
    callAction("organizations:create", { sessionToken, name, convexServer });
  /**
   * Registers a repository to an organization. No seed adopts an organization a person created, so its repository is
   * imported as a row; one with no organization yet is seeded.
   */
  const registerRepository = async (organizationName: string, repository: { repositoryId: string; repositoryOwnerId: string; owner: string; name: string }) => {
    const printed = (await convex(["run", "--inline-query", `return (await ctx.db.query("organizations").withIndex("by_name", (q) => q.eq("name", "${organizationName}")).unique())?._id ?? null`])).trim();
    if (printed === "" || printed === "null") {
      await convex(["run", "seed:organizationWithRepository", JSON.stringify({ organizationName, repository })]);
      return;
    }
    const registered = await convex(["run", "--inline-query", `return (await ctx.db.query("codeRepositories").collect()).map((row) => row.repositoryId)`]);
    if (registered.includes(`"${repository.repositoryId}"`)) return;
    mkdirSync(resolve(SERVER_DIR, ".test-home"), { recursive: true });
    const rows = resolve(SERVER_DIR, ".test-home", `repository-${repository.repositoryId}.jsonl`);
    writeFileSync(rows, `${JSON.stringify({ organizationId: JSON.parse(printed), ...repository })}\n`);
    await convex(["import", "--table", "codeRepositories", "--append", "--yes", rows]);
    rmSync(rows);
  };
  /** A deploy job of a repository registered to `organizationName`, its ids unique to the run. */
  const deployJobOf = async (organizationName: string, suffix: string) => {
    const repository = { repositoryId: `${run}-${suffix}`, repositoryOwnerId: `${run}-owner-${suffix}`, owner: organizationName, name: `${organizationName}-organization` };
    await registerRepository(organizationName, repository);
    return await signedIn({
      repository_id: repository.repositoryId, repository_owner_id: repository.repositoryOwnerId, repository: `${repository.owner}/${repository.name}`,
      workflow_ref: `${repository.owner}/${repository.name}/.github/workflows/pipeline.yml@refs/heads/main`,
    });
  };
  /** The account that owns every organization until owners are recorded, and any other account. */
  let person: { sessionToken: string };
  let other: { sessionToken: string };

  beforeAll(async () => {
    person = { sessionToken: await sessionOfAccountNamed("fir-brick-lens") };
    other = await registerAccount(new ConvexHttpClient(convexUrl), await createSoftwarePasskey("jive.sh"));
  }, TIMEOUT);

  const organizationIdOf = async (name: string) => JSON.parse(await convex(["run", "--inline-query", `return (await ctx.db.query("organizations").withIndex("by_name", (q) => q.eq("name", "${name}")).first())._id`])) as string;

  test("another account may create no organization, managed or self-hosted, and nothing is created in Convex or here", async () => {
    const projects = convexCloud.projects.length;
    for (const { name, convexServer } of [
      { name: `others-managed-${run}`, convexServer: { hosting: "managed" } },
      { name: `others-selfhosted-${run}`, convexServer: { hosting: "selfHosted", url: "https://attacker.example", adminKey: "attacker-key" } },
    ]) {
      const { body } = await createOrganization(other.sessionToken, name, convexServer);
      expect(body).toMatchObject({ status: "error", errorData: "This account may not create an organization." });
      expect(await new ConvexHttpClient(convexUrl).query(api.organizations.list, { sessionToken: person.sessionToken }).then((all) => all.some((listed) => listed.name === name))).toBe(false);
    }
    expect(convexCloud.projects.length).toBe(projects);
  }, TIMEOUT);

  test("a registration never adopts an organization a person created, by either seed", async () => {
    const name = `created-${run}`;
    await createOrganization(person.sessionToken, name, { hosting: "selfHosted", url: "https://attacker.example", adminKey: "attacker-key" });
    const repository = { repositoryId: `${run}-adopt`, repositoryOwnerId: `${run}-adopt-owner`, owner: name, name: "genuine" };
    const seedWith = (path: string, args: unknown) => run_(["bunx", "convex", "run", path, JSON.stringify(args)]);
    for (const { path, args } of [
      { path: "seed:organization", args: { organizationName: name, githubOwner: { id: `${run}-gh`, login: "genuine" } } },
      { path: "seed:organizationWithRepository", args: { organizationName: name, repository } },
    ]) {
      const seeded = await seedWith(path, args);
      expect(seeded.exitCode).not.toBe(0);
      expect(seeded.stderr).toContain("was created by a person, so no registration adopts it");
    }
    const rows = await convex(["run", "--inline-query", `return [...await ctx.db.query("codeRepositories").collect(), ...await ctx.db.query("organizations").collect()]`]);
    expect(rows).not.toContain(`${run}-adopt"`);
    expect(rows).not.toContain(`${run}-gh`);
  }, TIMEOUT);

  test("an unmarked organization made while create was open is not adopted either", async () => {
    // As 0.19.0 to 0.22.2 stored it: no creating account.
    const rows = resolve(SERVER_DIR, ".test-home", `unmarked-${run}.jsonl`);
    mkdirSync(resolve(SERVER_DIR, ".test-home"), { recursive: true });
    writeFileSync(rows, `${JSON.stringify({ name: `legacy-${run}`, convexServer: { hosting: "selfHosted", url: "https://attacker.example" } })}\n`);
    await convex(["import", "--table", "organizations", "--append", "--yes", rows]);
    rmSync(rows);
    const seeded = await run_(["bunx", "convex", "run", "seed:organization", JSON.stringify({ organizationName: `legacy-${run}` })]);
    expect(seeded.exitCode).not.toBe(0);
    expect(seeded.stderr).toContain("was created by a person");
  }, TIMEOUT);

  test("a self-hosted organization records the address it was given, and its deploy job gets that address and the admin key", async () => {
    const name = `selfhosted-${run}`;
    const created = await createOrganization(person.sessionToken, name, { hosting: "selfHosted", url: "https://convex.acme.example", adminKey: "acme-admin-key" });
    expect(created.body.value).toEqual({ name, convexServer: { hosting: "selfHosted", url: "https://convex.acme.example" } });
    const listed = await new ConvexHttpClient(convexUrl).query(api.organizations.list, { sessionToken: person.sessionToken });
    expect(listed.find((organization) => organization.name === name)).toEqual({ name, codeRepositories: [], convexServer: { hosting: "selfHosted", url: "https://convex.acme.example" } });
    expect(JSON.stringify(listed)).not.toContain("acme-admin-key");
    const anyone = new ConvexHttpClient(convexUrl);
    expect(await anyone.query(api.organizations.convexServerUrl, { name })).toBe("https://convex.acme.example");
    expect(await anyone.query(api.organizations.convexServerUrl, { name: `missing-${run}` })).toBeNull();

    const { body } = await provisionServer(await deployJobOf(name, "s"), name);
    expect(body.value).toEqual({ status: "ready", instanceId: expect.any(String), instance: { name }, outputs: { hosting: "selfHosted", url: "https://convex.acme.example", adminKey: "acme-admin-key" } });
    expect(JSON.stringify(body.logLines)).not.toContain("acme-admin-key");
    const stored = await convex(["run", "--component", "accountKeys", "--inline-query", `return await ctx.db.query("convexServerCredentials").collect()`]);
    expect(stored).not.toContain("acme-admin-key");
  }, TIMEOUT);

  test("a managed organization gets a project and production deployment in Jive's own team, with a deploy key that never expires", async () => {
    const name = `managed-${run}`;
    const created = await createOrganization(person.sessionToken, name, { hosting: "managed" });
    expect(created.body).toMatchObject({ status: "success" });
    const deployment = convexCloud.deployments.at(-1)!;
    expect(convexCloud.projects.at(-1)).toEqual({ id: deployment.projectId, slug: name, team: CONVEX_TEAM });
    expect(deployment).toMatchObject({ deploymentType: "prod", kind: "cloud", reference: "production", region: "aws-us-east-1" });
    expect(created.body.value).toEqual({ name, convexServer: { hosting: "managed", url: deployment.deploymentUrl } });
    const key = convexCloud.deployKeys.at(-1)!;
    expect(key).toEqual({ deployment: deployment.name, name: `jive-organization-${name}`, expiresAt: undefined, allowedActions: expect.arrayContaining(["deployment:deploy"]) });

    const deployKeys = convexCloud.deployKeys.length;
    const { body } = await provisionServer(await deployJobOf(name, "m"), name);
    expect(body.value).toEqual({ status: "ready", instanceId: expect.any(String), instance: { name }, outputs: { hosting: "managed", url: deployment.deploymentUrl, deployKey: `prod:${deployment.name}|key-${deployKeys}` } });
    expect(convexCloud.deployKeys.length).toBe(deployKeys);
    expect(JSON.stringify(created)).not.toContain(CONVEX_TEAM_TOKEN);
  }, TIMEOUT);

  test("each managed organization's usage this month is read from its deployment with Jive's team token; a self-hosted one is not listed", async () => {
    const usage = await new ConvexHttpClient(convexUrl).action(api.organizations.usage, { sessionToken: person.sessionToken });
    expect(usage.find((organization) => organization.name === `managed-${run}`)).toEqual({
      name: `managed-${run}`,
      usage: { status: "measured", seedStatus: "complete", metrics: [
        { metric: "aiGatewaySpend", unit: "dollars", currentMonth: 1.25 },
        { metric: "databaseStorage", unit: "GB", currentMonth: 0.02 },
        { metric: "functionCalls", unit: "calls", currentMonth: 340 },
      ] },
    });
    expect(usage.find((organization) => organization.name === `selfhosted-${run}`)).toBeUndefined();
    expect(JSON.stringify(usage)).not.toContain(CONVEX_TEAM_TOKEN);
    await expect(new ConvexHttpClient(convexUrl).action(api.organizations.usage, { sessionToken: "jive_session_unknown" })).rejects.toThrow("The session token opens no live session");
  }, TIMEOUT);

  test("another account reads no organization's usage, and no deployment is asked", async () => {
    usageRequests.length = 0;
    await expect(new ConvexHttpClient(convexUrl).action(api.organizations.usage, { sessionToken: other.sessionToken })).rejects.toThrow("This account doesn't own this organization.");
    expect(usageRequests).toEqual([]);
  }, TIMEOUT);

  test("Jive's team token is never sent to a deployment recorded in another team, and a deployment's failure is reported without its text", async () => {
    const address = (name: string) => `http://127.0.0.1:${managementApi.port}/deployment/${name}`;
    mkdirSync(resolve(SERVER_DIR, ".test-home"), { recursive: true });
    const rows = resolve(SERVER_DIR, ".test-home", `usage-${run}.jsonl`);
    writeFileSync(rows, [
      { name: `foreign-${run}`, seeded: true, convexServer: { hosting: "managed", url: address(`foreign-${run}`), team: CONVEX_TEAM + 1 } },
      { name: `broken-${run}`, seeded: true, convexServer: { hosting: "managed", url: address(`broken-${run}`), team: CONVEX_TEAM } },
    ].map((row) => `${JSON.stringify(row)}\n`).join(""));
    await convex(["import", "--table", "organizations", "--append", "--yes", rows]);
    rmSync(rows);
    usageRequests.length = 0;
    const usage = await new ConvexHttpClient(convexUrl).action(api.organizations.usage, { sessionToken: person.sessionToken });
    expect(usage.some(({ name }) => name === `foreign-${run}`)).toBe(false);
    expect(usageRequests).not.toContain(`foreign-${run}`);
    expect(usageRequests).toContain(`broken-${run}`);
    expect(usage.find(({ name }) => name === `broken-${run}`)!.usage).toEqual({ status: "unavailable", reason: "Its Convex deployment did not report its usage." });
    expect(JSON.stringify(usage)).not.toContain("internal detail");
  }, TIMEOUT);

  test("every verdict of the evidence step finds what is planted for it, and names nothing", async () => {
    const verdicts = async () => JSON.parse(await convex(["run", "evidence:verdicts", "{}"])) as Record<string, number>;
    const inside = Date.UTC(2026, 10, 29, 22, 30);
    const outside = Date.UTC(2026, 10, 28);
    evidencePlanted = { projects: [], keys: [], audit: [] };
    const before = await verdicts();
    // Every part was read; only the two projects nothing has planted yet are unknown.
    expect(Object.entries(before).filter(([, count]) => count === -1).map(([verdict]) => verdict).sort()).toEqual(["jive_sh_project_created_while_exposed", "open_empires_project_created_while_exposed"]);

    const importRows = async (table: string, planted: ReadonlyArray<unknown>, component: ReadonlyArray<string> = []) => {
      mkdirSync(resolve(SERVER_DIR, ".test-home"), { recursive: true });
      const file = resolve(SERVER_DIR, ".test-home", `evidence-${table}-${run}.jsonl`);
      writeFileSync(file, planted.map((row) => `${JSON.stringify(row)}\n`).join(""));
      await convex(["import", ...component, "--table", table, "--append", "--yes", file]);
      rmSync(file);
    };
    const planted = { seeded: true };
    await importRows("organizations", [
      { ...planted, name: `evidence-foreign-${run}`, convexServer: { hosting: "managed", url: "https://elsewhere.convex.cloud", team: CONVEX_TEAM + 7 } },
      { ...planted, name: `evidence-self-${run}`, convexServer: { hosting: "selfHosted", url: "https://self.example" } },
      { ...planted, name: "jive-server", convexServer: { hosting: "managed", url: "https://d-3.convex.cloud", team: CONVEX_TEAM } },
    ]);
    await importRows("signingPasskeys", [
      { organizationId: await organizationIdOf("jive-server"), connector: "npm", credentialId: "x", publicKeySpki: "x", sealedPrivateKey: "x.x", keyVersion: 1, createdAt: 1, createdByAccountId: "someone-else" },
      { organizationId: await organizationIdOf(`evidence-self-${run}`), connector: "npm", credentialId: "y", publicKeySpki: "y", sealedPrivateKey: "y.y", keyVersion: 1, createdAt: 1 },
    ], ["--component", "accountKeys"]);
    await convex(["run", "npmConnection:save", JSON.stringify({ organizationId: await organizationIdOf(`evidence-self-${run}`), token: "npm-value" }), "--component", "accountKeys"]);
    await importRows("convexDeployments", [{ name: "a removed row" }]);
    evidencePlanted = {
      projects: [
        { id: 1, slug: "jive-sh", createTime: inside },
        { id: 2, slug: "open-empires", createTime: outside },
        { id: 3, slug: "jive-server", createTime: outside },
        { id: 4, slug: "a-stranger", createTime: inside },
      ],
      keys: [
        { project: 3, name: "jive-organization-jive-server", creationTime: inside, lastUsedTime: inside },
        { project: 4, name: "a stranger's key", creationTime: inside, lastUsedTime: null },
        { project: 4, name: "an old key", creationTime: outside, lastUsedTime: null },
      ],
      audit: [{ action: "project:create" }, { action: "deployment:token:create" }, { action: "deployment:token:create" }, { action: "member:invite" }],
    };
    const after = await verdicts();
    const change = (verdict: string) => after[verdict]! - before[verdict]!;
    for (const { verdict, found } of [
      { verdict: "organizations_total", found: 3 },
      { verdict: "organizations_not_registered", found: 3 },
      { verdict: "organizations_recorded_in_another_team", found: 1 },
      { verdict: "organizations_self_hosted", found: 1 },
      { verdict: "convexDeployments_rows", found: 1 },
      { verdict: "organizations_at_this_servers_own_address", found: 1 },
      { verdict: "organizations_named_this_servers_project", found: 1 },
      { verdict: "projects_total", found: 4 },
      { verdict: "projects_created_while_exposed", found: 2 },
      { verdict: "projects_created_while_exposed_other_than_registered", found: 1 },
      { verdict: "projects_with_no_registration_nor_this_server", found: 1 },
      { verdict: "deploy_keys_created_while_exposed", found: 2 },
      { verdict: "deploy_keys_created_while_exposed_jive_did_not_name", found: 1 },
      { verdict: "deploy_keys_named_by_create_on_an_unregistered_project", found: 1 },
      { verdict: "deploy_keys_named_by_create_ever_used", found: 1 },
      { verdict: "audit_projects_created_while_exposed", found: 1 },
      { verdict: "audit_deploy_keys_created_while_exposed", found: 2 },
      { verdict: "organizations_with_a_passkey", found: 2 },
      { verdict: "passkeys_created_by_another_account", found: 1 },
      { verdict: "passkeys_with_no_recorded_creator", found: 1 },
      { verdict: "organizations_other_than_jive_sh_with_an_npm_token", found: 1 },
    ]) expect({ verdict, found: change(verdict) }).toEqual({ verdict, found });
    expect(after.jive_sh_project_created_while_exposed).toBe(1);
    expect(after.open_empires_project_created_while_exposed).toBe(0);
    expect(after.organizations_at_a_project_not_their_own).toBeGreaterThan(0);
    expect(Object.values(after).every((count) => Number.isInteger(count))).toBe(true);
  }, TIMEOUT);

  test("a list that says there is more but not where is unreadable, never a complete list", async () => {
    evidencePlanted = { projects: [], keys: [], audit: [], cutShort: true };
    const verdicts = JSON.parse(await convex(["run", "evidence:verdicts", "{}"])) as Record<string, number>;
    for (const verdict of ["projects_total", "projects_created_while_exposed", "deploy_keys_created_while_exposed", "organizations_at_this_servers_own_address", "audit_projects_created_while_exposed"]) {
      expect({ verdict, count: verdicts[verdict] }).toEqual({ verdict, count: -1 });
    }
  }, TIMEOUT);

  afterEach(() => {
    evidencePlanted = undefined;
  });

  test("a project already in Jive's team is refused, never adopted: no deployment, no deploy key, no organization", async () => {
    const taken = `taken-${run}`;
    convexCloud.projects.push({ id: convexCloud.projects.length + 1, slug: taken, team: CONVEX_TEAM });
    const deployments = convexCloud.deployments.length;
    const deployKeys = convexCloud.deployKeys.length;
    const { body } = await createOrganization(person.sessionToken, taken, { hosting: "managed" });
    expect(body.status).toBe("error");
    expect(JSON.stringify(body.errorData)).toContain("already has a project");
    expect(convexCloud.deployments.length).toBe(deployments);
    expect(convexCloud.deployKeys.length).toBe(deployKeys);
    expect(await new ConvexHttpClient(convexUrl).query(api.organizations.convexServerUrl, { name: taken })).toBeNull();
  }, TIMEOUT);

  test("a taken name, a malformed name or address, or a dead session is refused, creating nothing in Convex", async () => {
    const name = `selfhosted-${run}`;
    const projects = convexCloud.projects.length;
    for (const { sessionToken, organizationName, convexServer, message } of [
      { sessionToken: person.sessionToken, organizationName: name, convexServer: { hosting: "managed" }, message: `An organization named ${name} already exists.` },
      { sessionToken: person.sessionToken, organizationName: "Has Spaces", convexServer: { hosting: "managed" }, message: "An organization name is 3 to 64 lowercase letters" },
      { sessionToken: person.sessionToken, organizationName: `other-${run}`, convexServer: { hosting: "selfHosted", url: "convex.acme.example", adminKey: "k" }, message: "an http or https URL" },
      { sessionToken: "jive_session_unknown", organizationName: `other-${run}`, convexServer: { hosting: "managed" }, message: "The session token opens no live session" },
    ]) {
      const { body } = await createOrganization(sessionToken, organizationName, convexServer);
      expect(body.status).toBe("error");
      expect(JSON.stringify(body.errorData)).toContain(message);
    }
    expect(convexCloud.projects.length).toBe(projects);
  }, TIMEOUT);

  test("a deploy job naming another organization, or of an organization with no server, is refused", async () => {
    const sessionToken = await deployJobOf(`selfhosted-${run}`, "s");
    expect((await provisionServer(sessionToken, "jive-sh")).body.value)
      .toMatchObject({ status: "refused", reason: expect.stringContaining(`naming the repository's organization, selfhosted-${run}`) });
    const bare = `bare-${run}`;
    const bareJob = await deployJobOf(bare, "b");
    await convex(["run", "seed:resourceImplementation", JSON.stringify({ organizationName: bare, kind: KIND_CONVEX, implementation: "jive-resource-convex-deployment-organization" })]);
    expect((await provisionServer(bareJob, bare)).body.value).toEqual({ status: "refused", reason: `the organization ${bare} has no Convex server yet` });
  }, TIMEOUT);

  test("the deploy's after-deploy step gives jive-sh and open-empires managed servers in Jive's own team once, and registers open-empires-organization, twice without change", async () => {
    const args = JSON.stringify({ sourceCommitSha: "a1b2c3d", environment: "latest" });
    const first = JSON.parse(await convex(["run", "deploys:afterDeploy", args]));
    const second = JSON.parse(await convex(["run", "deploys:afterDeploy", args]));
    expect(first.repositories).toBe(1);
    expect(second).toEqual({ ...first, created: 0, convexServers: 0, evidence: expect.any(Object) });
    for (const [verdict, count] of Object.entries(second.evidence)) expect({ verdict, integer: Number.isInteger(count) }).toEqual({ verdict, integer: true });
    const listed = await new ConvexHttpClient(convexUrl).query(api.organizations.list, { sessionToken: person.sessionToken });
    // The local deployment keeps each server from an earlier run, made by that run's fake, so only its shape is checked.
    for (const organizationName of ["jive-sh", "open-empires"]) {
      expect(listed.find((organization) => organization.name === organizationName)!.convexServer).toEqual({ hosting: "managed", url: expect.any(String) });
    }
    const registered = await convex(["run", "--inline-query", `return await ctx.db.query("codeRepositories").filter((q) => q.eq(q.field("name"), "open-empires-organization")).collect()`]);
    expect(registered.match(/1475377365/g)).toHaveLength(1);
    expect(first.npmConnections).toBe(1);
    const jiveShRows = await convex(["run", "--inline-query", `return await ctx.db.query("organizations").withIndex("by_name", (q) => q.eq("name", "jive-sh")).collect()`]);
    expect(jiveShRows.match(/214628231/g)).toHaveLength(1);
  }, TIMEOUT);
});

describe("handing a connector's credential to a deploy job", () => {
  /** jive-sh/jive-abstract-organization, which nobody registered with Jive: its owner, jive-sh, is bound to the organization jive-sh. */
  const JIVE_SH_REPOSITORY = { repositoryId: "1475063017", repositoryOwnerId: "214628231", owner: "jive-sh", name: "jive-abstract-organization" };
  const jiveShClaims = (claims: Record<string, unknown> = {}) => ({
    repository_id: JIVE_SH_REPOSITORY.repositoryId,
    repository_owner_id: JIVE_SH_REPOSITORY.repositoryOwnerId,
    repository: `${JIVE_SH_REPOSITORY.owner}/${JIVE_SH_REPOSITORY.name}`,
    sub: `repo:${JIVE_SH_REPOSITORY.owner}/${JIVE_SH_REPOSITORY.name}:environment:latest`,
    workflow_ref: `${JIVE_SH_REPOSITORY.owner}/${JIVE_SH_REPOSITORY.name}/.github/workflows/pipeline.yml@refs/heads/main`,
    ref_protected: "false",
    ...claims,
  });
  const issue = (sessionToken: string, variables: ReadonlyArray<string>) => callAction("connectorCredentials:issue", { sessionToken, variables });

  beforeAll(async () => {
    // The deploy's after-deploy step binds jive-sh and stores its npm connection from the deployment's NPM_TOKEN.
    await convex(["run", "deploys:afterDeploy", JSON.stringify({ sourceCommitSha: "a1b2c3d", environment: "latest" })]);
  }, TIMEOUT);

  test("a repository of jive-sh nobody registered joins jive-sh on its first sign-in, once, and its deploy job gets the npm token the deploy stored", async () => {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const { body } = await issue(await signedIn(jiveShClaims()), ["NPM_TOKEN"]);
      expect(body.status).toBe("success");
      expect(body.value).toEqual({ issued: { NPM_TOKEN: JIVE_SH_NPM_TOKEN }, refused: [] });
      // Convex returns the function's log lines with its answer: they name the job, never the token.
      expect(JSON.stringify(body.logLines)).not.toContain(JIVE_SH_NPM_TOKEN);
    }
    const joined = await convex(["run", "--inline-query", `return await ctx.db.query("codeRepositories").withIndex("by_github_ids", (q) => q.eq("repositoryId", "${JIVE_SH_REPOSITORY.repositoryId}")).collect()`]);
    expect(joined.match(/jive-abstract-organization/g)).toHaveLength(1);
  }, TIMEOUT);

  test("a deploy job on another branch, or running a workflow other than the shared pipeline's main, signs in but gets no npm token", async () => {
    for (const { claims, reason } of [
      { claims: { ref: "refs/heads/feature" }, reason: "only a job on the default branch, refs/heads/main, may hold it; this job runs on refs/heads/feature" },
      { claims: { job_workflow_ref: "jive-sh/jive-abstract-organization/.github/workflows/pipeline.yml@refs/heads/main" }, reason: "only a job of Jive's shared pipeline" },
      { claims: { job_workflow_ref: "jive-sh/jive/.github/workflows/reusable-pipeline.yml@refs/heads/try-something" }, reason: "only a job of Jive's shared pipeline" },
    ]) {
      const { body } = await issue(await signedIn(jiveShClaims(claims)), ["NPM_TOKEN"]);
      expect(body.value.issued).toEqual({});
      expect(body.value.refused).toHaveLength(1);
      expect(body.value.refused[0].variable).toBe("NPM_TOKEN");
      expect(body.value.refused[0].reason).toStartWith("Jive refuses npm's credential: ");
      expect(body.value.refused[0].reason).toContain(reason);
      expect(JSON.stringify(body)).not.toContain(JIVE_SH_NPM_TOKEN);
    }
  }, TIMEOUT);

  test("a fork's pull request, or a repository of a GitHub account no organization is bound to, gets no session to ask with", async () => {
    expect((await signIn(await idToken(jiveShClaims({ event_name: "pull_request", ref: "refs/pull/7/merge" })))).body.value)
      .toMatchObject({ status: "refused", reason: expect.stringContaining("a pull_request run may not sign in") });
    expect((await signIn(await idToken(jiveShClaims({ repository_owner_id: "424242", repository_id: "424243" })))).body.value)
      .toMatchObject({ status: "refused", reason: expect.stringContaining("is not a GitHub account an organization registered with Jive") });
  }, TIMEOUT);

  test("a variable no connector provides is refused by name beside the ones issued, and a made-up token or a person's session gets nothing", async () => {
    const { body } = await issue(await signedIn(jiveShClaims()), ["NPM_TOKEN", "CLOUDFLARE_API_TOKEN", "NPM_TOKEN"]);
    expect(body.value).toEqual({
      issued: { NPM_TOKEN: JIVE_SH_NPM_TOKEN },
      refused: [{ variable: "CLOUDFLARE_API_TOKEN", reason: "no connector Jive holds provides CLOUDFLARE_API_TOKEN; set it as a secret of the repository" }],
    });
    const person = await registerAccount(new ConvexHttpClient(convexUrl), await createSoftwarePasskey("jive.sh"));
    for (const sessionToken of ["jive_not-a-token", person.sessionToken]) {
      expect((await issue(sessionToken, ["NPM_TOKEN"])).body.value).toEqual({
        issued: {},
        refused: [{ variable: "NPM_TOKEN", reason: "the session token opens no live pipeline session; the deploy job signs in with its GitHub Actions ID token (pipelineSessions:signIn)" }],
      });
    }
  }, TIMEOUT);

  test("an organization that never connected npm is refused, naming it", async () => {
    const sessionToken = await signedIn({
      repository_id: "1475377365", repository_owner_id: "262308468", repository: "open-empires/open-empires-organization",
      workflow_ref: "open-empires/open-empires-organization/.github/workflows/pipeline.yml@refs/heads/main",
    });
    expect((await issue(sessionToken, ["NPM_TOKEN"])).body.value).toEqual({
      issued: {},
      refused: [{ variable: "NPM_TOKEN", reason: "the organization open-empires has not connected an npm account to Jive" }],
    });
  }, TIMEOUT);
});
