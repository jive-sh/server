import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { ConvexClient, ConvexHttpClient } from "convex/browser";
import { ConvexError } from "convex/values";
import { api } from "../convex/_generated/api";
import { sha256Hex } from "../convex/model/tokens";
import { PLATFORM_ADMIN_FIXTURE, registerAccount, sessionOfPlatformAdmin } from "./support/accounts";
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
  /** Every request the registry was sent, as `GET /path`. */
  requests: [] as Array<string>,
};

/** Convex's Management API as the fake serves it: Jive's team and its token, its projects, deployments and minted keys. */
const CONVEX_TEAM = 4242;
const CONVEX_TEAM_TOKEN = "convex-team-test-token";
const TEAM_OF_TOKEN = new Map([[CONVEX_TEAM_TOKEN, CONVEX_TEAM]]);
const convexCloud = {
  loseProjectResponse: false,
  loseDeploymentResponse: false,
  refuseDeploymentList: false,
  refuseDeployment: false,
  projectCreates: 0,
  deploymentCreates: 0,
  /** What every call is answered with instead, when a test asks for it. */
  notJson: undefined as string | undefined,
  /** This server's own project and deployment are there from the start, as in production. */
  projects: [{ id: 1, slug: "jive-server", team: CONVEX_TEAM }] as Array<{ id: number; slug: string; team: number }>,
  deployments: ["d-jive-server", "d-jive-server-second"].map((name) => ({ projectId: 1, name, deploymentType: "prod", deploymentUrl: `https://${name.slice(2)}.convex.cloud`, kind: "cloud" })) as Array<{ projectId: number; name: string; deploymentType: string; deploymentUrl: string; kind: string }>,
  deployKeys: [] as Array<{ deployment: string; name: string; expiresAt: number | undefined; allowedActions: Array<string>; value: string }>,
  unauthorized: 0,
};
/** Each deployment asked for its usage, by name. */
let snapshotUsage = 340;
let snapshotWaiting = 2;
const usageRequests: Array<string> = [];
let managementApi: ReturnType<typeof Bun.serve>;

let signingKey: CryptoKey;
let otherSigningKey: CryptoKey;
let registry: ReturnType<typeof Bun.serve>;
let devServer: DevServer | undefined;
let convexUrl: string;
let holdPublisherResponseFor: string | undefined;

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
  organizationName, kind: KIND, implementation: "jive-connector-package-registry-npm",
})]);

beforeAll(async () => {
  const trusted = await generateGithubActionsJwks();
  signingKey = trusted.signingKey;
  otherSigningKey = (await generateGithubActionsJwks()).signingKey;

  registry = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 60,
    async fetch(request) {
      const url = new URL(request.url);
      npm.requests.push(`${request.method} ${url.pathname}`);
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
        if (request.method === "POST" && decodeURIComponent(trust[1]!) === holdPublisherResponseFor) {
          const [config] = (await request.json()) as Array<any>;
          npm.trust.push({ id: "accepted-during-timeout", type: config.type, claims: config.claims });
          npm.trustRequests += 1;
          holdPublisherResponseFor = undefined;
          await Bun.sleep(35_000);
          return Response.json([config]);
        }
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
          functionCalls: { unit: "calls", usage: { current_day: 12, current_month: snapshotUsage } },
          databaseStorage: { unit: "GB", usage: { current_day: 0.01, current_month: 0.02 } },
          aiGatewaySpend: { unit: "dollars", usage: { current_day: 0.5, current_month: 1.25 } },
        } });
      }
      const queryPath = new URL(request.url).pathname.match(/^\/deployment\/([^/]+)\/api\/query$/);
      if (queryPath !== null) {
        if (request.headers.get("authorization") !== `Convex ${CONVEX_TEAM_TOKEN}`) return new Response("unauthorized", { status: 401 });
        const { path } = await request.json() as { path: string };
        return Response.json({ status: "success", value: path === "_system/cli/modules:apiSpec"
          ? [{ identifier: "workflows.js:installedWorkflows" }]
          : [{ name: "refine", registered: { version: 1, queued: snapshotWaiting, inSteps: 1, ends: [{ end: "Done", tasks: 3 }] } }] });
      }
      const team = TEAM_OF_TOKEN.get((request.headers.get("authorization") ?? "").replace(/^Bearer /, ""));
      if (team === undefined) {
        convexCloud.unauthorized += 1;
        return new Response("unauthorized", { status: 401 });
      }
      if (convexCloud.notJson !== undefined) return new Response(convexCloud.notJson, { status: 200 });
      const path = new URL(request.url).pathname;
      const body = request.method === "POST" ? await request.json() as any : undefined;
      if (path === "/token_details") return Response.json({ type: "teamToken", teamId: team, id: 1, name: "test", createTime: 0 });
      const project = path.match(/^\/teams\/(\d+)\/projects\/([^/]+)$/);
      if (project !== null) {
        const found = Number(project[1]) === team ? convexCloud.projects.find((candidate) => candidate.team === team && candidate.slug === decodeURIComponent(project[2]!)) : undefined;
        return found === undefined ? Response.json({ code: "ProjectNotFound" }, { status: 404 }) : Response.json({ id: found.id, slug: found.slug, teamId: team });
      }
      if (path === `/teams/${team}/create_project`) {
        convexCloud.projectCreates += 1;
        const created = { id: convexCloud.projects.length + 1, slug: body.projectName as string, team };
        convexCloud.projects.push(created);
        if (convexCloud.loseProjectResponse) { convexCloud.loseProjectResponse = false; return Response.json({ lost: true }); }
        return Response.json({ id: created.id, slug: created.slug, projectId: created.id });
      }
      const deployments = path.match(/^\/projects\/(\d+)\/(list_deployments|create_deployment)$/);
      if (deployments !== null) {
        const projectId = Number(deployments[1]);
        if (deployments[2] === "list_deployments") {
          if (convexCloud.refuseDeploymentList) {
            convexCloud.refuseDeploymentList = false;
            return new Response("unavailable", { status: 503 });
          }
          return Response.json(convexCloud.deployments.filter((d) => d.projectId === projectId));
        }
        convexCloud.deploymentCreates += 1;
        if (convexCloud.refuseDeployment) { convexCloud.refuseDeployment = false; return new Response("unavailable", { status: 503 }); }
        const name = `happy-otter-${100 + convexCloud.deployments.length}`;
        const created = { projectId, name, deploymentType: body.type as string, deploymentUrl: `http://127.0.0.1:${managementApi.port}/deployment/${name}`, kind: "cloud", reference: body.reference, region: body.region, isDefault: body.isDefault };
        convexCloud.deployments.push(created);
        if (convexCloud.loseDeploymentResponse) { convexCloud.loseDeploymentResponse = false; return Response.json({ lost: true }); }
        return Response.json(created);
      }
      const deployKey = path.match(/^\/deployments\/([^/]+)\/create_deploy_key$/);
      if (deployKey !== null) {
        const value = `prod:${deployKey[1]}|${crypto.randomUUID()}`;
        convexCloud.deployKeys.push({ deployment: deployKey[1]!, name: body.name, expiresAt: body.expiresAt, allowedActions: body.allowedActions, value });
        return Response.json({ deployKey: value });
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

  // Existing registered organizations arrive with targets; a server release must never allocate replacements.
  for (const organizationName of ["jive-sh", "open-empires"]) {
    const organizationId = await convex(["run", "seed:organization", JSON.stringify({ organizationName })]);
    const projectId = convexCloud.projects.length + 1;
    convexCloud.projects.push({ id: projectId, slug: organizationName, team: CONVEX_TEAM });
    const name = `existing-${organizationName}`;
    const deploymentUrl = `http://127.0.0.1:${managementApi.port}/deployment/${name}`;
    convexCloud.deployments.push({ projectId, name, deploymentType: "prod", deploymentUrl, kind: "cloud" });
    await convex(["run", "organizations:recordConvexServer", JSON.stringify({ organizationId: JSON.parse(organizationId), convexServer: { hosting: "managed", url: deploymentUrl, team: CONVEX_TEAM } })]);
  }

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

  test("provisioning refuses a made-up token, a person naming no pipeline or one they don't own, and a pipeline session once it is deleted", async () => {
    const noSession = () => ({ body: { value: { status: "refused", reason: "the session token opens no live session; sign in with `jive login`, or a deploy job with `jive login --cicd`" } } });
    expect(await provision("jive_not-a-token")).toMatchObject(noSession());

    const person = await registerAccount(new ConvexHttpClient(convexUrl), await createSoftwarePasskey("jive.sh"));
    expect(await provision(person.sessionToken)).toMatchObject({ body: { value: { status: "refused", reason: expect.stringContaining("a person names the pipeline they provision for") } } });
    const named = { sessionToken: person.sessionToken, kind: KIND, instance: { packageName: PACKAGE }, pipeline: { repository: { owner: REPOSITORY.owner, name: REPOSITORY.name }, environment: "latest" } };
    expect(await callAction("provision", named)).toMatchObject({ body: { value: { status: "refused", reason: "chaine-dance/jive-test-package is not a code repository registered to an organization this account owns" } } });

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
  test("a new package answers passkeyApproval with only npm's second-factor page, publishing nothing", async () => {
    expect(await provision(await signedIn({}))).toEqual({ httpStatus: 200, body: expect.objectContaining({ status: "success", value: {
      status: "passkeyApproval",
      reason: `npm asks for its security key to publish ${PACKAGE}'s placeholder`,
      url: SECOND_FACTOR_PAGE,
      rpId: "www.npmjs.com",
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

  test("the signed deploy of an organization without a legacy npm key uses its own live browser session", async () => {
    const organizationName = "native-npm-fixture";
    const repository = { repositoryId: "901001", repositoryOwnerId: "901002", owner: organizationName, name: "package" };
    const { organizationId } = JSON.parse(await convex(["run", "seed:organizationWithRepository", JSON.stringify({ organizationName, repository })]));
    await configureNpm(organizationName);
    const repo = repository.owner + "/" + repository.name;
    const deploy = () => signedIn({
      sub: "repo:" + repo + ":environment:latest",
      repository: repo, repository_id: repository.repositoryId, repository_owner_id: repository.repositoryOwnerId,
      workflow_ref: repo + "/.github/workflows/pipeline.yml@refs/heads/main",
    });
    const connect = async (expiresAt: number) => JSON.parse(await convex(["run", "--component", "packageRegistryNpm", "connection:connect", JSON.stringify({
      organization: organizationId, reach: ["*"], blob: JSON.stringify({ token: NPM_TOKEN, endable: false, sessionExpiresAt: expiresAt }),
    })]));
    const packageName = PACKAGE + "-native";
    const previousTrust = npm.trust;
    npm.packages.set(packageName, { maintainers: ["jive-test-account"], publishedBy: ["trust-native"] });
    npm.trust = [{ id: "trust-native", type: "github", claims: { repository: repo, workflow_ref: { file: "pipeline.yml" }, environment: "latest" } }];
    try {
      const connected = await connect(Date.now() + 600_000);
      expect(connected).toMatchObject({ status: "connected" });
      expect((await provision(await deploy(), { instance: { packageName } })).body.value)
        .toMatchObject({ status: "ready", instance: { packageName } });
      expect(await connect(Date.now() - 1)).toMatchObject({ status: "connected", connection: connected.connection });
      expect((await provision(await deploy(), { instance: { packageName } })).body.value)
        .toEqual({ status: "refused", reason: "This npm session expired. Reconnect npm in Jive." });
    } finally {
      npm.packages.delete(packageName);
      npm.trust = previousTrust;
    }
  }, TIMEOUT);

  test("another deploy job's claim answers inProgress, and the package provisions once it is released", async () => {
    await convex(["run", "--component", "packageRegistryNpm", "resource:claim", JSON.stringify({ packageName: PACKAGE, holder: "another-job", expiresInMs: 60_000 })]);
    expect((await provision(await signedIn({}))).body.value).toEqual({ status: "inProgress", retryAfterSeconds: 10 });
    expect(await packagesProvision(await signedIn({}))).toMatchObject({ body: { value: { status: "inProgress" } } });
    await convex(["run", "--component", "packageRegistryNpm", "resource:release", JSON.stringify({ packageName: PACKAGE, holder: "another-job" })]);
    expect(await provision(await signedIn({}))).toMatchObject({ body: { value: { status: "ready" } } });
  }, TIMEOUT);

  test("a timed-out registration can be reconciled by the same repository", async () => {
    const name = PACKAGE + "-retry";
    const previousTrust = npm.trust;
    const previousRequests = npm.trustRequests;
    npm.packages.set(name, { maintainers: ["jive-test-account"], publishedBy: [] });
    npm.trust = [];
    holdPublisherResponseFor = name;
    try {
      const session = await signedIn({});
      const input = { instance: { packageName: name } };
      expect(await provision(session, input)).toMatchObject({
        httpStatus: 200,
        body: { status: "success", value: { status: "refused", reason: expect.stringContaining("took too long") } },
      });
      expect(npm.trustRequests).toBe(previousRequests + 1);
      expect(await provision(session, input)).toMatchObject({
        body: { status: "success", value: { status: "ready", instance: { packageName: name } } },
      });
      expect(npm.trustRequests).toBe(previousRequests + 1);
    } finally {
      holdPublisherResponseFor = undefined;
      npm.trust = previousTrust;
      npm.trustRequests = previousRequests;
    }
  }, TIMEOUT);

  test("another repository asking for the same package name is refused", async () => {
    await convex(["run", "seed:organizationWithRepository", JSON.stringify({
      organizationName: "jive-test",
      repository: { repositoryId: "900003", repositoryOwnerId: REPOSITORY.repositoryOwnerId, owner: "chaine-dance", name: "impostor" },
    })]);
    expect((await provision(await signedIn({ repository_id: "900003", repository: "chaine-dance/impostor" }))).body.value)
      .toEqual({ status: "refused", reason: `${PACKAGE} is provisioned for another code repository` });
  }, TIMEOUT);

  describe("a name npm gives no new package, which npm's URLs would read as the package another repository is bound to", () => {
    /** Each reaches PACKAGE's URL, or a package npm would keep apart from it only by its capitals. */
    const names = [
      "@chaine.dance/x/../@chaine.dance%2fjive-test-package",
      "@chaine.dance/x/%2e%2e/@chaine.dance%2fjive-test-package",
      "@chaine.dance/x\\..\\@chaine.dance%2fjive-test-package",
      "@chaine.dance%2fjive-test-package",
      "@chaine.dance\\jive-test-package",
      "@chaine.dance/jive-test-package?x",
      "@chaine.dance/jive-test-package#x",
      "@chaine.dance/jive-test\t-package",
      "@chaine.dance/Jive-Test-Package",
    ];
    const refusedFor = (name: string) => ({ status: "refused", reason: `${JSON.stringify(name)} isn't a name npm gives a new package` });
    /** What the connector keeps: every package's row and every claim on one. */
    const kept = async () => await Promise.all(["packages", "provisioningClaims"].map((table) =>
      convex(["run", "--component", "packageRegistryNpm", "--inline-query", `return await ctx.db.query("${table}").collect()`])));

    test.each([
      { caller: "provision", call: async (sessionToken: string, packageName: string) => (await provision(sessionToken, { instance: { packageName } })).body.value },
      { caller: "packages:provision", call: async (sessionToken: string, packageName: string) => (await callAction("packages:provision", { sessionToken, registry: "npm", packageName })).body.value },
    ])("is refused by $caller before npm is asked or anything is stored", async ({ call }) => {
      const sessionToken = await signedIn({ repository_id: "900003", repository: "chaine-dance/impostor" });
      const before = { kept: await kept(), trust: structuredClone(npm.trust) };
      npm.requests.length = 0;
      const answers: Array<{ name: string; answer: unknown; requests: Array<string> }> = [];
      for (const name of names) {
        const answer = await call(sessionToken, name);
        answers.push({ name, answer, requests: npm.requests.splice(0) });
      }
      expect(answers).toEqual(names.map((name) => ({ name, answer: refusedFor(name), requests: [] })));
      expect({ kept: await kept(), trust: npm.trust }).toEqual(before);
    }, TIMEOUT);
  });

  test("a job on an unprotected branch signs in but may not provision a package", async () => {
    expect((await provision(await signedIn({ ref_protected: "false" }))).body.value)
      .toEqual({ status: "refused", reason: "the job runs on refs/heads/main, an unprotected branch or tag; protect it on GitHub to let it provision" });
    expect((await packagesProvision(await signedIn({ ref_protected: "false" }))).body.value).toMatchObject({ status: "refused", reason: expect.stringContaining("an unprotected branch or tag") });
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
    expect((await configure(KIND, "jive-connector-package-registry-jsr")).stderr).toContain("is not an installed implementation of connector-package-registry");
    expect((await configure("connector-chat", "jive-connector-chat-slack")).stderr).toContain("is not a resource kind this server knows");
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
  test("managed allocation fence: both registered names refuse create and preserve their existing deployments", async () => {
    const projects = convexCloud.projectCreates;
    const deployments = convexCloud.deploymentCreates;
    for (const name of ["jive-sh", "open-empires"]) {
      const organizationId = await organizationIdOf(name);
      const readTarget = async () => JSON.parse(await convex(["run", "organizations:convexServerOf", JSON.stringify({ organizationId })]));
      const original = await readTarget();
      expect(original.convexServer.url).toContain(`/deployment/existing-${name}`);
      expect((await createOrganization(person.sessionToken, name, { hosting: "managed" })).body).toMatchObject({
        status: "error", errorData: `An organization named ${name} already exists.`,
      });
      expect(await readTarget()).toEqual(original);
    }
    expect(convexCloud.projectCreates).toBe(projects);
    expect(convexCloud.deploymentCreates).toBe(deployments);
  }, TIMEOUT);
  test("managed allocation fence: concurrency and completed retries allocate only once", async () => {
    const name = `fence-concurrent-${run}`;
    const projects = convexCloud.projectCreates;
    const deployments = convexCloud.deploymentCreates;
    const replies = await Promise.all(Array.from({ length: 6 }, () => createOrganization(person.sessionToken, name, { hosting: "managed" })));
    expect(replies.some(reply => reply.body.status === "success")).toBe(true);
    const retry = await createOrganization(person.sessionToken, name, { hosting: "managed" });
    expect({ replies: replies.map(({ body }) => body), retry: retry.body }).toMatchObject({ retry: { status: "success" } });
    expect(convexCloud.projectCreates - projects).toBe(1);
    expect(convexCloud.deploymentCreates - deployments).toBe(1);
  }, TIMEOUT);

  test("managed allocation fence: unknown project response never adopts a slug or allocates again", async () => {
    const name = `fence-project-${run}`;
    convexCloud.loseProjectResponse = true;
    const projects = convexCloud.projectCreates;
    expect((await createOrganization(person.sessionToken, name, { hosting: "managed" })).body.status).toBe("error");
    expect((await createOrganization(person.sessionToken, name, { hosting: "managed" })).body.status).toBe("error");
    expect(convexCloud.projectCreates - projects).toBe(1);
    expect(convexCloud.deployments.some(d => d.projectId === convexCloud.projects.find(p => p.slug === name)?.id)).toBe(false);
  }, TIMEOUT);

  test("managed allocation fence: a lost deployment response recovers the proven project's target", async () => {
    const name = `fence-deployment-${run}`;
    convexCloud.loseDeploymentResponse = true;
    const projects = convexCloud.projectCreates;
    const deployments = convexCloud.deploymentCreates;
    expect((await createOrganization(person.sessionToken, name, { hosting: "managed" })).body.status).toBe("error");
    const retry = await createOrganization(person.sessionToken, name, { hosting: "managed" });
    expect(retry.body.status).toBe("success");
    expect(convexCloud.projectCreates - projects).toBe(1);
    expect(convexCloud.deploymentCreates - deployments).toBe(1);
    expect((await createOrganization(person.sessionToken, name, { hosting: "managed" })).body).toEqual(retry.body);
  }, TIMEOUT);

  test("managed allocation fence: retries resume a recorded project before the deployment request", async () => {
    const name = `fence-recorded-project-${run}`;
    convexCloud.refuseDeploymentList = true;
    const projects = convexCloud.projectCreates;
    const deployments = convexCloud.deploymentCreates;
    expect((await createOrganization(person.sessionToken, name, { hosting: "managed" })).body.status).toBe("error");
    expect(convexCloud.projectCreates - projects).toBe(1);
    expect(convexCloud.deploymentCreates - deployments).toBe(0);
    const selfHosted = await createOrganization(person.sessionToken, name, { hosting: "selfHosted", url: "https://self-hosted.example", adminKey: "fake-key" });
    expect(selfHosted.body.status).toBe("error");
    const replies = await Promise.all(Array.from({ length: 4 }, () => createOrganization(person.sessionToken, name, { hosting: "managed" })));
    expect(replies.some(reply => reply.body.status === "success")).toBe(true);
    expect(convexCloud.projectCreates - projects).toBe(1);
    expect(convexCloud.deploymentCreates - deployments).toBe(1);
  }, TIMEOUT);

  test("managed allocation fence: a project with an uncertain missing deployment never reallocates", async () => {
    const name = `fence-pending-${run}`;
    convexCloud.refuseDeployment = true;
    const deployments = convexCloud.deploymentCreates;
    expect((await createOrganization(person.sessionToken, name, { hosting: "managed" })).body.status).toBe("error");
    expect((await createOrganization(person.sessionToken, name, { hosting: "managed" })).body.status).toBe("error");
    expect(convexCloud.deploymentCreates - deployments).toBe(1);
  }, TIMEOUT);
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
  // Numeric GitHub ids for the repository whose administrator proof the local fixture supplies.
  const selfHostedRepositoryId = String(parseInt(run, 36));
  const selfHostedOwnerId = "5025138";
  /** A deploy job of a repository registered to `organizationName`, its ids unique to the run. */
  const deployJobOf = async (organizationName: string, suffix: string) => {
    const repository = { repositoryId: suffix === "s" ? selfHostedRepositoryId : `${run}-${suffix}`, repositoryOwnerId: suffix === "s" ? selfHostedOwnerId : `${run}-owner-${suffix}`, owner: organizationName, name: `${organizationName}-organization` };
    await registerRepository(organizationName, repository);
    return await signedIn({
      repository_id: repository.repositoryId, repository_owner_id: repository.repositoryOwnerId, repository: `${repository.owner}/${repository.name}`,
      workflow_ref: `${repository.owner}/${repository.name}/.github/workflows/pipeline.yml@refs/heads/main`,
    });
  };
  /** The account that may create organizations, and owns each one it creates, and any other account. */
  let person: { sessionToken: string };
  let other: { sessionToken: string };

  beforeAll(async () => {
    person = { sessionToken: await sessionOfPlatformAdmin() };
    other = await registerAccount(new ConvexHttpClient(convexUrl), await createSoftwarePasskey("jive.sh"));
  }, TIMEOUT);

  const organizationIdOf = async (name: string) => JSON.parse(await convex(["run", "--inline-query", `return (await ctx.db.query("organizations").withIndex("by_name", (q) => q.eq("name", "${name}")).first())._id`])) as string;

  test("an account without the admin platform role creates a self-hosted organization it owns, and is refused a managed one until billing exists; nothing is created in Convex", async () => {
    const projects = convexCloud.projects.length;
    const managed = await createOrganization(other.sessionToken, `others-managed-${run}`, { hosting: "managed" });
    // First, so what is created is checked whatever the answer was.
    expect(convexCloud.projects.length).toBe(projects);
    expect(managed.body).toMatchObject({ status: "error", errorData: "Managed organizations need billing details, which are coming soon. Create a self-hosted organization meanwhile." });
    const selfHostedName = `others-selfhosted-${run}`;
    const selfHosted = await createOrganization(other.sessionToken, selfHostedName, { hosting: "selfHosted", url: "https://others.example", adminKey: "others-key" });
    expect(selfHosted.body).toMatchObject({ status: "success", value: { name: selfHostedName, convexServer: { hosting: "selfHosted", url: "https://others.example" } } });
    const list = (sessionToken: string) => new ConvexHttpClient(convexUrl).query(api.organizations.list, { sessionToken }).then((all) => all.map((listed) => listed.name));
    expect(await list(other.sessionToken)).toContain(selfHostedName);
    expect(await list(other.sessionToken)).not.toContain(`others-managed-${run}`);
    expect(await list(person.sessionToken)).not.toContain(selfHostedName);
    expect(convexCloud.projects.length).toBe(projects);
  }, TIMEOUT);

  test("an owner removes a self-hosted organization with no repository or connection, and frees its name; nobody else can, nor remove a managed one or one with a repository", async () => {
    const client = new ConvexHttpClient(convexUrl);
    const refusal = (promise: Promise<unknown>) => promise.then(() => "no refusal", (error: { data?: unknown; message: string }) => typeof error.data === "string" ? error.data : error.message);
    const remove = (sessionToken: string, name: string) => client.mutation(api.organizations.remove, { sessionToken, name });
    const list = (sessionToken: string) => client.query(api.organizations.list, { sessionToken }).then((all) => all.map((listed) => listed.name));
    const name = `removable-${run}`;
    const selfHosted = { hosting: "selfHosted", url: "https://removable.example", adminKey: "removable-key" };
    expect((await createOrganization(other.sessionToken, name, selfHosted)).body.status).toBe("success");

    expect(await refusal(remove(person.sessionToken, name))).toBe("This organization is unavailable to this account.");
    expect(await refusal(remove("jive_not-a-token", name))).toContain("no live session");
    expect(await list(other.sessionToken)).toContain(name);

    const organizationId = JSON.parse(await convex(["run", "--inline-query", `return (await ctx.db.query("organizations").withIndex("by_name", (q) => q.eq("name", "${name}")).unique())._id`])) as string;
    await remove(other.sessionToken, name);
    expect(await list(other.sessionToken)).not.toContain(name);
    // Nothing Jive kept for it is left.
    const leftOver = JSON.parse(await convex(["run", "--inline-query", `return { organization: await ctx.db.get("${organizationId}"), memberships: (await ctx.db.query("organizationMemberships").collect()).filter((row) => row.organizationId === "${organizationId}").length, implementations: (await ctx.db.query("resourceImplementations").collect()).filter((row) => row.organizationId === "${organizationId}").length }`]));
    expect(leftOver).toEqual({ organization: null, memberships: 0, implementations: 0 });
    const credential = await convex(["run", "--component", "accountKeys", "--inline-query", `return (await ctx.db.query("convexServerCredentials").collect()).filter((row) => row.organizationId === "${organizationId}").length`]);
    expect(JSON.parse(credential)).toBe(0);
    // The name is free again.
    expect((await createOrganization(other.sessionToken, name, selfHosted)).body.status).toBe("success");
    await remove(other.sessionToken, name);

    // A managed organization the person owns: refused, and kept.
    const managed = `removable-managed-${run}`;
    expect((await createOrganization(person.sessionToken, managed, { hosting: "managed" })).body.status).toBe("success");
    expect(await refusal(remove(person.sessionToken, managed))).toBe("Only a self-hosted organization can be removed.");
    expect(await list(person.sessionToken)).toContain(managed);

    // One with a registered repository: refused, and kept.
    const withRepository = `removable-repository-${run}`;
    expect((await createOrganization(other.sessionToken, withRepository, selfHosted)).body.status).toBe("success");
    await registerRepository(withRepository, { repositoryId: `${run}-removable`, repositoryOwnerId: `${run}-removable-owner`, owner: withRepository, name: "kept" });
    expect(await refusal(remove(other.sessionToken, withRepository))).toBe("Remove the organization's repositories and connections first.");
    expect(await list(other.sessionToken)).toContain(withRepository);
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
    await convex(["run", "organizations:initializeMemberships", "{}"]);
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
    expect(await anyone.query(api.organizations.convexServerUrl, { name })).toBeNull();
    expect(await anyone.query(api.organizations.convexServerUrl, { name, sessionToken: other.sessionToken })).toBeNull();
    expect(await anyone.query(api.organizations.convexServerUrl, { name, sessionToken: person.sessionToken })).toBe("https://convex.acme.example");
    expect(await anyone.query(api.organizations.convexServerUrl, { name: `missing-${run}` })).toBeNull();

    const pipeline = await deployJobOf(name, "s");
    const before = await provisionServer(pipeline, name);
    expect(before.body.value).toMatchObject({ status: "refused", reason: expect.stringContaining("Confirm the infrastructure repository") });
    expect(JSON.stringify(before.body)).not.toContain("acme-admin-key");
    expect(await boundTo(name)).toBeUndefined();
    const setup = { sessionToken: person.sessionToken, name, resource: "infrastructureRepository" };
    const repository = { owner: name, name: `${name}-organization`, immutableId: selfHostedRepositoryId,
      ownerImmutableId: selfHostedOwnerId, id: `${name}/${name}-organization` };
    const { proofId } = JSON.parse(await convex(["run", "organizations:reserveSelfHostedRepositoryProof",
      JSON.stringify({ ...setup, owner: name, repository: repository.name })]));
    const recorded = JSON.parse(await convex(["run", "organizations:recordRequiredResource", JSON.stringify({
      ...setup, repository, verifiedServer: { hosting: "selfHosted", url: "https://convex.acme.example" },
      githubProof: { proofId, permission: "admin", defaultBranch: "main", authenticatedUserId: "45", collaboratorUserId: "45" },
    })]));
    expect(recorded.status).toBe("recorded");
    const { body } = await provisionServer(pipeline, name);
    expect(body.value).toEqual({ status: "ready", instanceId: expect.any(String), instance: { name }, outputs: { hosting: "selfHosted", url: "https://convex.acme.example", adminKey: "acme-admin-key" } });
    expect(JSON.stringify(body.logLines)).not.toContain("acme-admin-key");
    const stored = await convex(["run", "--component", "accountKeys", "--inline-query", `return await ctx.db.query("convexServerCredentials").collect()`]);
    expect(stored).not.toContain("acme-admin-key");
  }, TIMEOUT);

  /** The repository the organization's server is bound to, by GitHub's id, or undefined. */
  const boundTo = async (name: string) => {
    const printed = (await convex(["run", "--inline-query", `const row = await ctx.db.query("organizations").withIndex("by_name", (q) => q.eq("name", "${name}")).first(); const id = row?.convexServer?.codeRepositoryId; return id === undefined ? "unbound" : (await ctx.db.get(id)).repositoryId`])).trim();
    const id = JSON.parse(printed) as string;
    return id === "unbound" ? undefined : id;
  };
  const storedKeyOf = async (organizationId: string) => (JSON.parse(await convex(["run", "--component", "accountKeys", "--inline-query", `return await ctx.db.query("convexServerCredentials").collect()`])) as Array<{ organizationId: string }>)
    .filter((stored) => stored.organizationId === organizationId);
  const importRows = async (table: string, rows: ReadonlyArray<unknown>) => {
    mkdirSync(resolve(SERVER_DIR, ".test-home"), { recursive: true });
    const file = resolve(SERVER_DIR, ".test-home", `${table}-${crypto.randomUUID()}.jsonl`);
    writeFileSync(file, rows.map((row) => `${JSON.stringify(row)}\n`).join(""));
    await convex(["import", "--table", table, "--append", "--yes", file]);
    if (table === "organizations") await convex(["run", "organizations:initializeMemberships", "{}"]);
    rmSync(file);
  };
  /** A deploy job of a repository of the organization, with `claims` over the defaults. */
  const jobOfRepository = async (organizationName: string, repositoryId: string, claims: Record<string, unknown> = {}) => {
    const repository = { repositoryId, repositoryOwnerId: `${repositoryId}-owner`, owner: organizationName, name: `repository-${repositoryId}` };
    await registerRepository(organizationName, repository);
    return await signedIn({
      repository_id: repository.repositoryId, repository_owner_id: repository.repositoryOwnerId, repository: `${repository.owner}/${repository.name}`,
      workflow_ref: `${repository.owner}/${repository.name}/.github/workflows/pipeline.yml@refs/heads/main`,
      ...claims,
    });
  };

  test("a managed organization gets a project and production deployment in Jive's own team, and each deploy a key of its own that expires in an hour; none is stored", async () => {
    const name = `managed-${run}`;
    const created = await createOrganization(person.sessionToken, name, { hosting: "managed" });
    expect(created.body).toMatchObject({ status: "success" });
    const deployment = convexCloud.deployments.at(-1)!;
    expect(convexCloud.projects.at(-1)).toEqual({ id: deployment.projectId, slug: name, team: CONVEX_TEAM });
    // Its project's default production: with none, Convex's dashboard creates a second one when someone opens that page.
    expect(deployment).toMatchObject({ deploymentType: "prod", kind: "cloud", reference: "production", region: "aws-us-east-1", isDefault: true });
    expect(created.body.value).toEqual({ name, convexServer: { hosting: "managed", url: deployment.deploymentUrl } });
    const minted = () => convexCloud.deployKeys.filter((key) => key.deployment === deployment.name);
    expect(minted()).toEqual([]);

    const job = await deployJobOf(name, "m");
    for (let deploy = 1; deploy <= 2; deploy += 1) {
      const before = Date.now();
      const { body } = await provisionServer(job, name);
      const key = minted().at(-1)!;
      expect(body.value).toEqual({ status: "ready", instanceId: expect.any(String), instance: { name }, outputs: { hosting: "managed", url: deployment.deploymentUrl, deployKey: key.value } });
      expect(JSON.stringify(body.logLines)).not.toContain(key.value);
      expect(minted()).toHaveLength(deploy);
      expect(typeof key.expiresAt).toBe("number");
      expect(key.expiresAt!).toBeGreaterThanOrEqual(before + 60 * 60 * 1000);
      expect(key.expiresAt!).toBeLessThanOrEqual(Date.now() + 60 * 60 * 1000);
      expect(key.allowedActions).toContain("deployment:deploy");
    }
    expect(await storedKeyOf(await organizationIdOf(name))).toEqual([]);
    expect(JSON.stringify(created)).not.toContain(CONVEX_TEAM_TOKEN);
  }, TIMEOUT);

  test("a job that isn't the shared pipeline's deploy job on main gets no key and binds nothing", async () => {
    for (const { label, claims, reason } of [
      { label: "own", claims: { job_workflow_ref: "x/y/.github/workflows/pipeline.yml@refs/heads/main" }, reason: "only a job of Jive's shared pipeline" },
      { label: "branch", claims: { job_workflow_ref: "jive-sh/jive/.github/workflows/reusable-pipeline.yml@refs/heads/try" }, reason: "only a job of Jive's shared pipeline" },
      { label: "tag", claims: { ref: "refs/tags/v1" }, reason: "only a job on the default branch" },
      // Off main, and off the shared pipeline, an unprotected ref changes nothing.
      { label: "own-unprotected", claims: { job_workflow_ref: "x/y/.github/workflows/pipeline.yml@refs/heads/main", ref_protected: "false" }, reason: "only a job of Jive's shared pipeline" },
      { label: "pipeline-branch-unprotected", claims: { job_workflow_ref: "jive-sh/jive/.github/workflows/reusable-pipeline.yml@refs/heads/try", ref_protected: "false" }, reason: "only a job of Jive's shared pipeline" },
      { label: "branch-unprotected", claims: { ref: "refs/heads/try", ref_protected: "false" }, reason: "only a job on the default branch" },
      { label: "tag-unprotected", claims: { ref: "refs/tags/v1", ref_protected: "false" }, reason: "only a job on the default branch" },
    ]) {
      const name = `job-${label}-${run}`;
      expect((await createOrganization(person.sessionToken, name, { hosting: "managed" })).body.status).toBe("success");
      const job = await jobOfRepository(name, `${run}-${label}`, claims);
      const deployKeys = convexCloud.deployKeys.length;
      expect((await provisionServer(job, name)).body.value).toMatchObject({ status: "refused", reason: expect.stringContaining(reason) });
      expect(await boundTo(name)).toBeUndefined();
      expect(convexCloud.deployKeys.length).toBe(deployKeys);
    }
  }, TIMEOUT);

  test("a deploy job on an unprotected main gets its organization a key and binds its repository", async () => {
    const name = `unprotected-main-${run}`;
    expect((await createOrganization(person.sessionToken, name, { hosting: "managed" })).body.status).toBe("success");
    const job = await jobOfRepository(name, `${run}-unprotected-main`, { ref_protected: "false" });
    expect((await provisionServer(job, name)).body.value).toMatchObject({ status: "ready", outputs: { hosting: "managed" } });
    expect(await boundTo(name)).toBe(`${run}-unprotected-main`);
    // The binding holds there too: another repository of the organization, as unprotected, gets no key.
    const sibling = await jobOfRepository(name, `${run}-unprotected-sibling`, { ref_protected: "false" });
    const deployKeys = convexCloud.deployKeys.length;
    expect((await provisionServer(sibling, name)).body.value).toMatchObject({ status: "refused", reason: expect.stringContaining("which it is bound to") });
    expect(convexCloud.deployKeys.length).toBe(deployKeys);
  }, TIMEOUT);

  test("the first repository to provision is bound, and any other of the same organization is refused, with no key and the binding kept", async () => {
    for (const { name, first } of [{ name: `managed-${run}`, first: `${run}-m` }, { name: `selfhosted-${run}`, first: selfHostedRepositoryId }]) {
      expect(await boundTo(name)).toBe(first);
      const deployKeys = convexCloud.deployKeys.length;
      const { body } = await provisionServer(await jobOfRepository(name, `${run}-sibling-${name}`), name);
      expect(body.value).toEqual({ status: "refused", reason: `the Convex server of ${name} is deployed by ${name}/${name}-organization, which it is bound to` });
      expect(await boundTo(name)).toBe(first);
      expect(convexCloud.deployKeys.length).toBe(deployKeys);
    }
  }, TIMEOUT);

  test("a registered organization's server is deployed only by the repository its registration names, unbound or bound to another", async () => {
    await convex(["run", "deploys:afterDeploy", JSON.stringify({ sourceCommitSha: "a1b2c3d", environment: "latest" })]);
    const intruder = `${run}-intruder`;
    const job = await jobOfRepository("open-empires", intruder);
    const refusal = { status: "refused", reason: "the Convex server of open-empires is deployed by the repository its registration names" };
    const deployKeys = convexCloud.deployKeys.length;
    expect((await provisionServer(job, "open-empires")).body.value).toEqual(refusal);
    expect(await boundTo("open-empires")).toBe("1475377365");

    // Bound to another, as a repository that got there before the registration was compared would have left it.
    const id = await organizationIdOf("open-empires");
    const row = JSON.parse(await convex(["run", "--inline-query", `return await ctx.db.get("${id}")`]));
    const intruderId = JSON.parse(await convex(["run", "--inline-query", `return (await ctx.db.query("codeRepositories").collect()).find((r) => r.repositoryId === "${intruder}")._id`]));
    await convex(["run", "organizations:recordConvexServer", JSON.stringify({ organizationId: id, convexServer: { ...row.convexServer, codeRepositoryId: intruderId } })]);
    expect((await provisionServer(job, "open-empires")).body.value).toEqual(refusal);
    const deploy = await run_(["bunx", "convex", "run", "deploys:afterDeploy", JSON.stringify({ sourceCommitSha: "a1b2c3d", environment: "latest" })]);
    expect(deploy.exitCode).not.toBe(0);
    expect(deploy.stderr).toContain("is bound to a repository other than the one its registration names");
    await convex(["run", "organizations:recordConvexServer", JSON.stringify({ organizationId: id, convexServer: row.convexServer })]);
    expect(convexCloud.deployKeys.length).toBe(deployKeys);
  }, TIMEOUT);

  test("no key is minted for a row nobody can account for, another team's, a moved deployment, or this server's own project and deployment; nothing is bound", async () => {
    const project = (slug: string, deploymentUrl: string) => {
      const id = convexCloud.projects.length + 1;
      convexCloud.projects.push({ id, slug, team: CONVEX_TEAM });
      convexCloud.deployments.push({ projectId: id, name: `d-${slug}`, deploymentType: "prod", deploymentUrl, kind: "cloud" });
    };
    const server = (slug: string, team = CONVEX_TEAM) => ({ hosting: "managed", url: `https://${slug}.convex.cloud`, team });
    const names = { unaccounted: `unaccounted-${run}`, foreign: `foreignteam-${run}`, moved: `moved-${run}`, alias: `alias-${run}` };
    for (const slug of [names.unaccounted, names.foreign]) project(slug, `https://${slug}.convex.cloud`);
    project(names.moved, "https://elsewhere.convex.cloud");
    // A project of another name whose production deployment is this server's own.
    const aliasId = convexCloud.projects.length + 1;
    convexCloud.projects.push({ id: aliasId, slug: names.alias, team: CONVEX_TEAM });
    convexCloud.deployments.push({ projectId: aliasId, name: "d-jive-server", deploymentType: "prod", deploymentUrl: "https://jive-server.convex.cloud", kind: "cloud" });
    await importRows("organizations", [
      { name: names.unaccounted, convexServer: server(names.unaccounted) },
      { name: names.foreign, seeded: true, convexServer: server(names.foreign, CONVEX_TEAM + 1) },
      { name: names.moved, seeded: true, convexServer: server(names.moved) },
      { name: names.alias, seeded: true, convexServer: server("jive-server") },
    ]);
    // The local deployment keeps rows between runs, and two of one name can't be told apart.
    if ((await convex(["run", "--inline-query", `return (await ctx.db.query("organizations").collect()).filter((row) => row.name === "jive-server").length`])).trim() === "0") {
      await importRows("organizations", [{ name: "jive-server", seeded: true, convexServer: server("jive-server") }]);
    }
    const deployKeys = convexCloud.deployKeys.length;
    for (const { name, reason } of [
      { name: names.unaccounted, reason: "no record of who made" },
      { name: names.foreign, reason: "is not in Jive's Convex team" },
      { name: names.moved, reason: "whose production deployment is the one recorded" },
      { name: names.alias, reason: "this server's own deployment is no organization's" },
      { name: "jive-server", reason: "this server's own project is no organization's" },
    ]) {
      await convex(["run", "seed:resourceImplementation", JSON.stringify({ organizationName: name, kind: KIND_CONVEX, implementation: "jive-connector-backend-host-convex" })]);
      const job = await jobOfRepository(name, `${run}-job-${name}`);
      expect({ name, value: (await provisionServer(job, name)).body.value }).toEqual({ name, value: { status: "refused", reason: expect.stringContaining(reason) } });
      expect({ name, bound: await boundTo(name) }).toEqual({ name, bound: undefined });
    }
    expect(convexCloud.deployKeys.length).toBe(deployKeys);
    // Removed, so no later test finds them: this server's project is no organization's.
    expect((await createOrganization(person.sessionToken, "jive-server", { hosting: "managed" })).body.status).toBe("error");
  }, TIMEOUT);

  test("a reply of Convex's that is not JSON is never repeated in an error", async () => {
    const name = `not-json-${run}`;
    convexCloud.notJson = "<html>internal detail</html>";
    const { body } = await createOrganization(person.sessionToken, name, { hosting: "managed" });
    convexCloud.notJson = undefined;
    expect(body.status).toBe("error");
    // The local backend answers an error's whole text, log lines included, so a reply repeated anywhere would be here.
    expect(JSON.stringify(body)).toContain("is not JSON");
    expect(JSON.stringify(body)).not.toContain("internal");
    expect(JSON.stringify(body)).not.toContain("<html>");
  }, TIMEOUT);

  test("no key is minted when this server's own project, or its deployment, can't be found", async () => {
    const name = `managed-${run}`;
    const job = await deployJobOf(name, "m");
    const refusal = { status: "refused", reason: expect.stringContaining("this server's own deployment could not be found") };
    for (const part of ["projects", "deployments"] as const) {
      const kept = convexCloud[part];
      const deployKeys = convexCloud.deployKeys.length;
      if (part === "projects") convexCloud.projects = convexCloud.projects.filter(({ slug }) => slug !== "jive-server");
      else convexCloud.deployments = convexCloud.deployments.filter(({ projectId }) => projectId !== 1);
      const { body } = await provisionServer(job, name);
      if (part === "projects") convexCloud.projects = kept as typeof convexCloud.projects;
      else convexCloud.deployments = kept as typeof convexCloud.deployments;
      expect({ part, value: body.value }).toEqual({ part, value: refusal });
      expect(convexCloud.deployKeys.length).toBe(deployKeys);
    }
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

  test("the organization's tabs: connectors, workflows and billing, read inside Convex's runtime", async () => {
    const name = `managed-${run}`;
    const client = new ConvexHttpClient(convexUrl);
    const named = { sessionToken: person.sessionToken, name };
    const organizationId = JSON.parse(await convex(["run", "--inline-query", `return (await ctx.db.query("organizations").withIndex("by_name", (q) => q.eq("name", "${name}")).first())._id`])) as string;
    const packageName = `@chaine.dance/tabs-${run}`;
    await importRows("resourceImplementations", [{ organizationId, kind: KIND, implementation: "jive-connector-package-registry-npm" }]);
    await convex(["run", "--component", "accountKeys", "npmConnection:save", JSON.stringify({ organizationId, token: NPM_TOKEN })]);
    npm.packages.set(packageName, { maintainers: ["jive-test-account"], publishedBy: ["trust-tabs"] });
    npm.trust = [{ id: "trust-tabs", type: "github", claims: { repository: `${name}/${name}-organization`, workflow_ref: { file: "pipeline.yml" }, environment: "latest" } }];
    expect((await provision(await deployJobOf(name, "tabs"), { instance: { packageName } })).body.value).toMatchObject({ status: "ready" });
    const [github, npmConnector, convexConnector] = await client.query(api.organizations.connectors, named);
    expect(github).toMatchObject({ kind: "github", state: "notConnected" });
    expect(npmConnector).toMatchObject({ kind: "npm", state: "connected", resources: { packages: [{ name: packageName, codeRepository: { owner: name, name: `${name}-organization` } }] } });
    expect(convexConnector).toMatchObject({ kind: "convex", state: "connected", resources: { server: { hosting: "managed" } } });
    expect(await client.action(api.organizations.workflows, named)).toEqual({ status: "read", workflows: [{ name: "refine", running: 1, waiting: 2, ends: [{ name: "Done", count: 3 }] }] });
    expect(await client.action(api.organizations.billing, named)).toMatchObject({ hosting: "managed", usage: { status: "measured", complete: true, lines: [{ label: "Function calls", unit: "calls", value: 340, projectedCost: 0 }, {}, {}, {}, {}, {}, {}, {}, {}, {}] } });
    await expect(client.query(api.organizations.connectors, { ...named, sessionToken: other.sessionToken })).rejects.toThrow("This organization is unavailable to this account.");
  }, TIMEOUT);

  test("organization snapshot subscriptions deliver provider changes and hide demoted owner billing", async () => {
    const name = `live-reads-${run}`;
    const owner = { name, sessionToken: person.sessionToken };
    expect((await createOrganization(person.sessionToken, name, { hosting: "managed" })).body.status).toBe("success");
    const organizationId = JSON.parse(await convex(["run", "--inline-query", `return (await ctx.db.query("organizations").withIndex("by_name", (q) => q.eq("name", "${name}")).unique())._id`])) as string;
    const client = new ConvexClient(convexUrl);
    const billing: Array<number | string | undefined> = [];
    const workflows: Array<number | undefined> = [];
    client.onUpdate(api.organizations.billingSnapshot, owner, value => {
      if (value?.hosting === "managed") billing.push(value.usage.status === "measured" ? value.usage.lines[0]?.value : value.usage.status);
    });
    client.onUpdate(api.organizations.workflowsSnapshot, owner, value => {
      if (value?.status === "read") workflows.push(value.workflows[0]?.waiting);
    });
    const refresh = (kind: "billing" | "workflows") => convex(["run", "organizationSnapshots:refresh", JSON.stringify({ kind })]);
    const until = async (condition: () => boolean) => {
      const deadline = Date.now() + 8_000;
      while (!condition() && Date.now() < deadline) await Bun.sleep(20);
      expect(condition()).toBe(true);
    };
    try {
      await refresh("billing");
      await refresh("workflows");
      await until(() => billing.includes(340) && workflows.includes(2));
      snapshotUsage = 411;
      snapshotWaiting = 6;
      await refresh("billing");
      await refresh("workflows");
      await until(() => billing.includes(411) && workflows.includes(6));
      const accountId = JSON.parse(await convex(["run", "--inline-query", `return (await ctx.db.get("${organizationId}")).createdByAccountId`])) as string;
      await convex(["run", "organizationMemberships:set", JSON.stringify({ organizationId, accountId, role: "member" })]);
      await until(() => billing.at(-1) === "ownersOnly");
    } finally {
      snapshotUsage = 340;
      snapshotWaiting = 2;
      await client.close();
    }
  }, TIMEOUT);

  test("an account that owns no organization reads no organization's usage, and no deployment is asked", async () => {
    // A new account: `other` owns the self-hosted organization it created above.
    const ownsNone = await registerAccount(new ConvexHttpClient(convexUrl), await createSoftwarePasskey("jive.sh"));
    // After registering, which takes long enough for the billing refresh to ask deployments in the background.
    usageRequests.length = 0;
    await expect(new ConvexHttpClient(convexUrl).action(api.organizations.usage, { sessionToken: ownsNone.sessionToken })).rejects.toThrow("This account doesn't own this organization.");
    expect(usageRequests).toEqual([]);
  }, TIMEOUT);

  test("Jive's team token is never sent to a deployment recorded in another team, and a deployment's failure is reported without its text", async () => {
    const address = (name: string) => `http://127.0.0.1:${managementApi.port}/deployment/${name}`;
    const ownerId = JSON.parse(await convex(["run", "--inline-query", `return (await ctx.db.query("accounts").withIndex("by_username", (q) => q.eq("username", "${PLATFORM_ADMIN_FIXTURE}")).first())._id`]));
    mkdirSync(resolve(SERVER_DIR, ".test-home"), { recursive: true });
    const rows = resolve(SERVER_DIR, ".test-home", `usage-${run}.jsonl`);
    writeFileSync(rows, [
      { name: `foreign-${run}`, seeded: true, ownerAccountId: ownerId, convexServer: { hosting: "managed", url: address(`foreign-${run}`), team: CONVEX_TEAM + 1 } },
      { name: `broken-${run}`, seeded: true, ownerAccountId: ownerId, convexServer: { hosting: "managed", url: address(`broken-${run}`), team: CONVEX_TEAM } },
    ].map((row) => `${JSON.stringify(row)}\n`).join(""));
    await convex(["import", "--table", "organizations", "--append", "--yes", rows]);
    await convex(["run", "organizations:initializeMemberships", "{}"]);
    rmSync(rows);
    usageRequests.length = 0;
    const usage = await new ConvexHttpClient(convexUrl).action(api.organizations.usage, { sessionToken: person.sessionToken });
    expect(usage.some(({ name }) => name === `foreign-${run}`)).toBe(false);
    expect(usageRequests).not.toContain(`foreign-${run}`);
    expect(usageRequests).toContain(`broken-${run}`);
    expect(usage.find(({ name }) => name === `broken-${run}`)!.usage).toEqual({ status: "unavailable", reason: "Its Convex deployment did not report its usage." });
    expect(JSON.stringify(usage)).not.toContain("internal detail");
  }, TIMEOUT);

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
    await convex(["run", "seed:resourceImplementation", JSON.stringify({ organizationName: bare, kind: KIND_CONVEX, implementation: "jive-connector-backend-host-convex" })]);
    expect((await provisionServer(bareJob, bare)).body.value).toEqual({ status: "refused", reason: `the organization ${bare} has no Convex server yet` });
  }, TIMEOUT);

  test("the deploy's after-deploy step preserves existing registered targets and allocates nothing, twice without change", async () => {
    const args = JSON.stringify({ sourceCommitSha: "a1b2c3d", environment: "latest" });
    const projectCreates = convexCloud.projectCreates;
    const deploymentCreates = convexCloud.deploymentCreates;
    const first = JSON.parse(await convex(["run", "deploys:afterDeploy", args]));
    const second = JSON.parse(await convex(["run", "deploys:afterDeploy", args]));
    expect(first.repositories).toBe(1);
    expect(first.convexServers).toBe(0);
    expect(convexCloud.projectCreates).toBe(projectCreates);
    expect(convexCloud.deploymentCreates).toBe(deploymentCreates);
    expect(first.memberships.registeredWithOwner).toBe(2);
    expect(second).toEqual({
      ...first, created: 0, convexServers: 0, ownersRecorded: 0,
      devices: { sessions: 0, machines: 0, approvalDevices: 0 },
    });
    const listed = await new ConvexHttpClient(convexUrl).query(api.organizations.list, { sessionToken: person.sessionToken });
    for (const organizationName of ["jive-sh", "open-empires"]) {
      expect(listed.find((organization) => organization.name === organizationName)?.convexServer).toEqual({
        hosting: "managed", url: `http://127.0.0.1:${managementApi.port}/deployment/existing-${organizationName}`,
      });
    }
    const registered = await convex(["run", "--inline-query", `return await ctx.db.query("codeRepositories").filter((q) => q.eq(q.field("name"), "open-empires-organization")).collect()`]);
    expect(registered.match(/1475377365/g)).toHaveLength(1);
    expect(first.npmConnections).toBe(1);
    const jiveShRows = await convex(["run", "--inline-query", `return await ctx.db.query("organizations").withIndex("by_name", (q) => q.eq("name", "jive-sh")).collect()`]);
    expect(jiveShRows.match(/214628231/g)).toHaveLength(1);
  }, TIMEOUT);

  describe("a person provisioning for a pipeline they name", () => {
    interface Repository { readonly owner: string; readonly name: string }
    /** `provision` with a pipeline named, as `jive provision --repository` calls it. */
    const provisionFor = (sessionToken: string, input: { kind: string; instance: unknown; repository: Repository; environment?: string; extra?: Record<string, unknown> }) =>
      callAction("provision", {
        sessionToken, kind: input.kind, instance: input.instance,
        pipeline: { repository: input.repository, ...(input.environment === undefined ? {} : { environment: input.environment }), ...input.extra },
      });
    const provisionServerFor = (sessionToken: string, name: string, repository: Repository) =>
      provisionFor(sessionToken, { kind: KIND_CONVEX, instance: { name }, repository });
    const notOwned = ({ owner, name }: Repository) => ({ status: "refused", reason: `${owner}/${name} is not a code repository registered to an organization this account owns` });
    const NO_SESSION = { status: "refused", reason: "the session token opens no live session; sign in with `jive login`, or a deploy job with `jive login --cicd`" };
    const keyCount = () => convexCloud.deployKeys.length;
    const accountIdOf = async (sessionToken: string) => {
      const { username } = (await new ConvexHttpClient(convexUrl).query(api.accounts.me, { sessionToken }))!;
      return JSON.parse(await convex(["run", "--inline-query", `return (await ctx.db.query("accounts").withIndex("by_username", (q) => q.eq("username", "${username}")).first())._id`])) as string;
    };
    const rowOf = async (name: string) => JSON.parse(await convex(["run", "--inline-query", `return await ctx.db.query("organizations").withIndex("by_name", (q) => q.eq("name", "${name}")).first()`])) as Record<string, unknown>;
    /** A repository registered to the organization as a row, and what a person names it by. */
    const registered = async (organizationName: string, suffix: string): Promise<Repository> => {
      const repository = { repositoryId: `${run}-p-${suffix}`, repositoryOwnerId: `${run}-po-${suffix}`, owner: organizationName, name: `app-${suffix}` };
      await registerRepository(organizationName, repository);
      return { owner: repository.owner, name: repository.name };
    };
    /** A managed organization the owner created, unbound, with a repository registered to it. */
    const ownedOrganization = async (suffix: string) => {
      const name = `person-${suffix}-${run}`;
      expect((await createOrganization(person.sessionToken, name, { hosting: "managed" })).body.status).toBe("success");
      return { name, repository: await registered(name, suffix) };
    };
    let ownerId: string;
    let otherId: string;

    beforeAll(async () => {
      ownerId = await accountIdOf(person.sessionToken);
      otherId = await accountIdOf(other.sessionToken);
      await convex(["run", "deploys:afterDeploy", JSON.stringify({ sourceCommitSha: "a1b2c3d", environment: "latest" })]);
    }, TIMEOUT);

    test("the owner gets the server's address and a key of its own that expires in an hour, not logged or stored, and the server is bound to the repository they named", async () => {
      const { name, repository } = await ownedOrganization("owner");
      const before = Date.now();
      const { body } = await provisionServerFor(person.sessionToken, name, repository);
      const key = convexCloud.deployKeys.at(-1)!;
      expect(body.value).toEqual({ status: "ready", instanceId: expect.any(String), instance: { name }, outputs: { hosting: "managed", url: expect.any(String), deployKey: key.value } });
      expect(key.name).toStartWith(`jive-${repository.owner}-${repository.name}-person-`);
      expect(typeof key.expiresAt).toBe("number");
      expect(key.expiresAt!).toBeGreaterThanOrEqual(before + 60 * 60 * 1000);
      expect(key.expiresAt!).toBeLessThanOrEqual(Date.now() + 60 * 60 * 1000);
      expect(JSON.stringify(body.logLines)).not.toContain(key.value);
      expect(await storedKeyOf(await organizationIdOf(name))).toEqual([]);
      expect(await boundTo(name)).toBe(`${run}-p-owner`);
    }, TIMEOUT);

    test("a use of the session by provisioning extends it", async () => {
      const { name, repository } = await ownedOrganization("extends");
      const sessionToken = `jive_soon-${crypto.randomUUID()}`;
      await importRows("sessions", [{ accountId: ownerId, tokenHash: await sha256Hex(sessionToken), origin: "browser", createdAt: Date.now(), expiresAt: Date.now() + 2 * 60 * 1000 }]);
      expect((await provisionServerFor(sessionToken, name, repository)).body.value.status).toBe("ready");
      const me = await new ConvexHttpClient(convexUrl).query(api.accounts.me, { sessionToken });
      expect(me!.sessionExpiresAt).toBeGreaterThan(Date.now() + 23 * 60 * 60 * 1000);
    }, TIMEOUT);

    test("another account gets no key and binds nothing, whether it owns no organization or one of its own", async () => {
      const { name, repository } = await ownedOrganization("another");
      const keys = keyCount();
      expect((await provisionServerFor(other.sessionToken, name, repository)).body.value).toEqual(notOwned(repository));
      await importRows("organizations", [{ name: `others-own-${run}`, seeded: true, ownerAccountId: otherId }]);
      expect((await provisionServerFor(other.sessionToken, name, repository)).body.value).toEqual(notOwned(repository));
      expect(keyCount()).toBe(keys);
      expect(await boundTo(name)).toBeUndefined();
    }, TIMEOUT);

    test("a person naming a repository of an organization another account owns, or one registered to none, is refused the same way", async () => {
      // Theirs is whole, so nothing but the owner check stands between it and its admin key.
      const theirName = `others-whole-${run}`;
      await importRows("organizations", [{ name: theirName, seeded: true, ownerAccountId: otherId, convexServer: { hosting: "selfHosted", url: "https://theirs.example" } }]);
      await convex(["run", "seed:resourceImplementation", JSON.stringify({ organizationName: theirName, kind: KIND_CONVEX, implementation: "jive-connector-backend-host-convex" })]);
      await convex(["run", "--component", "accountKeys", "convexServer:store", JSON.stringify({ organizationId: await organizationIdOf(theirName), sealedCredential: "a.b", keyVersion: 1 })]);
      const theirs = await registered(theirName, "theirs");
      const unregistered = { owner: "chaine-dance", name: `unregistered-${run}` };
      const keys = keyCount();
      for (const repository of [theirs, unregistered]) {
        expect((await provisionServerFor(person.sessionToken, repository.owner, repository)).body.value).toEqual(notOwned(repository));
      }
      expect(keyCount()).toBe(keys);
    }, TIMEOUT);

    test("an organization with no owner is no one's, even its creator's or the registered owner's", async () => {
      const server = { hosting: "selfHosted", url: "https://ownerless.example" };
      await importRows("organizations", [
        { name: `ownerless-seeded-${run}`, seeded: true, convexServer: server },
        { name: `ownerless-created-${run}`, createdByAccountId: ownerId, convexServer: server },
      ]);
      for (const kind of ["seeded", "created"]) {
        const repository = await registered(`ownerless-${kind}-${run}`, `ownerless-${kind}`);
        expect((await provisionServerFor(person.sessionToken, `ownerless-${kind}-${run}`, repository)).body.value).toEqual(notOwned(repository));
      }
    }, TIMEOUT);

    test("a signed-out session, an expired one and a made-up token are refused", async () => {
      const { name, repository } = await ownedOrganization("dead");
      const signedOut = await sessionOfPlatformAdmin();
      await new ConvexHttpClient(convexUrl).mutation(api.sessions.signOut, { sessionToken: signedOut });
      const expired = `jive_expired-${crypto.randomUUID()}`;
      await importRows("sessions", [{ accountId: ownerId, tokenHash: await sha256Hex(expired), origin: "browser", createdAt: Date.now() - 2000, expiresAt: Date.now() - 1000 }]);
      const keys = keyCount();
      for (const sessionToken of [signedOut, expired, "jive_not-a-token"]) {
        expect((await provisionServerFor(sessionToken, name, repository)).body.value).toEqual(NO_SESSION);
      }
      expect(keyCount()).toBe(keys);
      expect(await boundTo(name)).toBeUndefined();
    }, TIMEOUT);

    test("a person's session can't act as a pipeline: it names one, carries no claims, and is handed no connector's credential", async () => {
      const { name, repository } = await ownedOrganization("pose");
      const keys = keyCount();
      expect((await provision(person.sessionToken, { kind: KIND_CONVEX, instance: { name } })).body).toMatchObject({ status: "success", value: { status: "refused", reason: expect.stringContaining("a person names the pipeline they provision for") } });
      for (const { sessionToken } of [person, other]) {
        expect(await packagesProvision(sessionToken)).toMatchObject({ body: { value: { status: "refused", reason: expect.stringContaining("a person names the pipeline they provision for") } } });
      }
      const job = { ref: "refs/heads/main", refProtected: true, eventName: "push", jobWorkflowRef: "jive-sh/jive/.github/workflows/reusable-pipeline.yml@refs/heads/main" };
      for (const extra of [{ job }, { organizationId: await organizationIdOf(name) }, { workflowFile: "evil.yml" }]) {
        expect((await provisionFor(person.sessionToken, { kind: KIND_CONVEX, instance: { name }, repository, extra })).body.status).toBe("error");
      }
      const issued = await callAction("connectorCredentials:issue", { sessionToken: person.sessionToken, variables: ["NPM_TOKEN"] });
      expect(issued.body).toMatchObject({ status: "success", value: { issued: {}, refused: [{ variable: "NPM_TOKEN", reason: expect.stringContaining("no live pipeline session") }] } });
      expect(keyCount()).toBe(keys);
      expect(await boundTo(name)).toBeUndefined();
    }, TIMEOUT);

    test("a deploy job names no pipeline, its own or another's: its claims say which it is", async () => {
      const { name, repository } = await ownedOrganization("jobnames");
      const job = await jobOfRepository(name, `${run}-jobnames`);
      const keys = keyCount();
      expect((await provisionServerFor(job, name, repository)).body.value).toEqual({ status: "refused", reason: "a deploy job provisions for its own pipeline and names none" });
      expect(keyCount()).toBe(keys);
      expect(await boundTo(name)).toBeUndefined();
    }, TIMEOUT);

    test("a person's deploy target is decided as a deploy job's is: the instance, the binding and the registration", async () => {
      const { name, repository } = await ownedOrganization("target");
      const second = await registered(name, "target-second");
      expect((await provisionServerFor(person.sessionToken, name, repository)).body.value.status).toBe("ready");
      const keys = keyCount();
      expect((await provisionServerFor(person.sessionToken, name, second)).body.value)
        .toEqual({ status: "refused", reason: `the Convex server of ${name} is deployed by ${name}/app-target, which it is bound to` });
      expect((await provisionServerFor(person.sessionToken, "jive-sh", repository)).body.value)
        .toMatchObject({ status: "refused", reason: expect.stringContaining(`naming the repository's organization, ${name}`) });
      const intruder = await registered("open-empires", "open-empires-intruder");
      expect((await provisionServerFor(person.sessionToken, "open-empires", intruder)).body.value)
        .toEqual({ status: "refused", reason: "the Convex server of open-empires is deployed by the repository its registration names" });
      expect(keyCount()).toBe(keys);
      expect(await boundTo(name)).toBe(`${run}-p-target`);
      expect(await boundTo("open-empires")).toBe("1475377365");
    }, TIMEOUT);

    test("a person is minted no key for a row nobody can account for, another team's server, a moved one, or this server's own, though they own the row", async () => {
      const names = { unaccounted: `p-unaccounted-${run}`, foreign: `p-foreign-${run}`, moved: `p-moved-${run}`, alias: `p-alias-${run}` };
      const server = (slug: string, team = CONVEX_TEAM) => ({ hosting: "managed", url: `https://${slug}.convex.cloud`, team });
      for (const { slug, url, deployment } of [
        { slug: names.unaccounted, url: `https://${names.unaccounted}.convex.cloud`, deployment: undefined },
        { slug: names.foreign, url: `https://${names.foreign}.convex.cloud`, deployment: undefined },
        { slug: names.moved, url: "https://elsewhere.convex.cloud", deployment: undefined },
        { slug: names.alias, url: "https://jive-server.convex.cloud", deployment: "d-jive-server" },
      ]) {
        const id = convexCloud.projects.length + 1;
        convexCloud.projects.push({ id, slug, team: CONVEX_TEAM });
        convexCloud.deployments.push({ projectId: id, name: deployment ?? `d-${slug}`, deploymentType: "prod", deploymentUrl: url, kind: "cloud" });
      }
      await importRows("organizations", [
        { name: names.unaccounted, ownerAccountId: ownerId, convexServer: server(names.unaccounted) },
        { name: names.foreign, seeded: true, ownerAccountId: ownerId, convexServer: server(names.foreign, CONVEX_TEAM + 1) },
        { name: names.moved, seeded: true, ownerAccountId: ownerId, convexServer: server(names.moved) },
        { name: names.alias, seeded: true, ownerAccountId: ownerId, convexServer: server("jive-server") },
      ]);
      const keys = keyCount();
      for (const { name, reason } of [
        { name: names.unaccounted, reason: "no record of who made" },
        { name: names.foreign, reason: "is not in Jive's Convex team" },
        { name: names.moved, reason: "whose production deployment is the one recorded" },
        { name: names.alias, reason: "this server's own deployment is no organization's" },
      ]) {
        await convex(["run", "seed:resourceImplementation", JSON.stringify({ organizationName: name, kind: KIND_CONVEX, implementation: "jive-connector-backend-host-convex" })]);
        const repository = await registered(name, name);
        expect({ name, value: (await provisionServerFor(person.sessionToken, name, repository)).body.value }).toEqual({ name, value: { status: "refused", reason: expect.stringContaining(reason) } });
        expect({ name, bound: await boundTo(name) }).toEqual({ name, bound: undefined });
      }
      expect(keyCount()).toBe(keys);
    }, TIMEOUT);

    test("whether the person still owns the organization is decided again before and inside the binding", async () => {
      const { name } = await ownedOrganization("again");
      const codeRepositoryId = JSON.parse(await convex(["run", "--inline-query", `return (await ctx.db.query("codeRepositories").collect()).find((r) => r.repositoryId === "${run}-p-again")._id`]));
      const target = { organizationId: await organizationIdOf(name), codeRepositoryId };
      for (const path of ["organizations:deployTarget", "organizations:bindConvexServer"]) {
        expect(JSON.parse(await convex(["run", path, JSON.stringify({ ...target, askedByAccountId: otherId })]))).toEqual({ status: "refused", reason: "This organization is unavailable to this account." });
      }
      expect(await boundTo(name)).toBeUndefined();
      expect(JSON.parse(await convex(["run", "organizations:bindConvexServer", JSON.stringify({ ...target, askedByAccountId: ownerId })])).status).toBe("allowed");
    }, TIMEOUT);

    test("a registered repository's row takes the owner and name its verified claims give it at each sign-in, so a name it gave up is no longer it", async () => {
      const { name, repository } = await ownedOrganization("renamed");
      const claims = (owner: string, repositoryName: string) => ({
        repository_id: `${run}-p-renamed`, repository_owner_id: `${run}-po-renamed`, repository: `${owner}/${repositoryName}`,
        workflow_ref: `${owner}/${repositoryName}/.github/workflows/pipeline.yml@refs/heads/main`,
      });
      const row = async () => JSON.parse(await convex(["run", "--inline-query", `const r = (await ctx.db.query("codeRepositories").collect()).filter((r) => r.repositoryId === "${run}-p-renamed"); return r.map(({ owner, name, organizationId }) => ({ owner, name, organizationId }))`]));
      const organizationId = await organizationIdOf(name);
      await signedIn(claims(repository.owner, repository.name));
      expect(await row()).toEqual([{ owner: name, name: repository.name, organizationId }]);
      await signedIn(claims("new-owner", "new-name"));
      expect(await row()).toEqual([{ owner: "new-owner", name: "new-name", organizationId }]);
      expect((await provisionServerFor(person.sessionToken, name, repository)).body.value).toEqual(notOwned(repository));
      expect((await provisionServerFor(person.sessionToken, name, { owner: "new-owner", name: "new-name" })).body.value.status).toBe("ready");
      // A token GitHub didn't sign, or a job that may not sign in, renames nothing.
      await signIn(await idToken(claims("evil", "evil"), otherSigningKey));
      await signIn(await idToken({ ...claims("evil", "evil"), event_name: "pull_request" }));
      expect(await row()).toEqual([{ owner: "new-owner", name: "new-name", organizationId }]);
    }, TIMEOUT);

    test("a deploy that registers a renamed repository again leaves the owner and name its verified claims gave it", async () => {
      const organizationName = `reseeded-${run}`;
      const repository = { repositoryId: `${run}-reseeded`, repositoryOwnerId: `${run}-reseeded-owner`, owner: organizationName, name: "before" };
      const seed = async () => { await convex(["run", "seed:organizationWithRepository", JSON.stringify({ organizationName, repository })]); };
      const row = async () => JSON.parse(await convex(["run", "--inline-query", `const r = (await ctx.db.query("codeRepositories").collect()).filter((r) => r.repositoryId === "${repository.repositoryId}"); return r.map(({ owner, name }) => ({ owner, name }))`]));
      await seed();
      expect(await row()).toEqual([{ owner: organizationName, name: "before" }]);
      await signedIn({
        repository_id: repository.repositoryId, repository_owner_id: repository.repositoryOwnerId, repository: `${organizationName}/after`,
        workflow_ref: `${organizationName}/after/.github/workflows/pipeline.yml@refs/heads/main`,
      });
      await seed();
      expect(await row()).toEqual([{ owner: organizationName, name: "after" }]);
    }, TIMEOUT);

    test("a name two registered repositories carry picks neither", async () => {
      const { name, repository } = await ownedOrganization("twice");
      await registerRepository(name, { repositoryId: `${run}-p-twice-again`, repositoryOwnerId: `${run}-po-twice-again`, ...repository });
      expect((await provisionServerFor(person.sessionToken, name, repository)).body.value).toEqual({ status: "refused", reason: `several registered code repositories are named ${name}/app-twice, so Jive picks none` });
      expect(await boundTo(name)).toBeUndefined();
    }, TIMEOUT);

    test("an unconfirmed self-hosted organization hands its admin key to neither the owner nor a deploy job", async () => {
      const name = `person-selfhosted-${run}`;
      await createOrganization(person.sessionToken, name, { hosting: "selfHosted", url: "https://own.example", adminKey: "own-admin-key" });
      const repository = await registered(name, "selfhosted");
      const answer = await provisionServerFor(other.sessionToken, name, repository);
      expect(answer.body.value).toEqual(notOwned(repository));
      expect(JSON.stringify(answer.body)).not.toContain("own-admin-key");
      const owner = await provisionServerFor(person.sessionToken, name, repository);
      expect(owner.body).toMatchObject({ status: "success", value: { status: "refused", reason: expect.stringContaining("Confirm the infrastructure repository") } });
      expect(JSON.stringify(owner.body)).not.toContain("own-admin-key");
      expect(await boundTo(name)).toBeUndefined();
      const { body } = await provisionServer(await signedIn({
        repository_id: `${run}-p-selfhosted`, repository_owner_id: `${run}-po-selfhosted`, repository: `${repository.owner}/${repository.name}`,
        workflow_ref: `${repository.owner}/${repository.name}/.github/workflows/pipeline.yml@refs/heads/main`,
      }), name);
      expect(body.value).toMatchObject({ status: "refused", reason: expect.stringContaining("Confirm the infrastructure repository") });
      expect(JSON.stringify(body.logLines)).not.toContain("own-admin-key");
    }, TIMEOUT);

    test("for an npm package the trusted publisher is the named pipeline's, its environment is required, and another account changes nothing on npm", async () => {
      const { name, repository } = await ownedOrganization("npm");
      await configureNpm(name);
      await convex(["run", "npmConnection:save", JSON.stringify({ organizationId: await organizationIdOf(name), token: NPM_TOKEN }), "--component", "accountKeys"]);
      const packageName = `@chaine.dance/person-${run}`;
      const ask = (sessionToken: string, environment?: string) => provisionFor(sessionToken, { kind: KIND, instance: { packageName }, repository, ...(environment === undefined ? {} : { environment }) });
      npm.packages.set(packageName, { maintainers: ["jive-test-account"], publishedBy: ["trust-p"] });
      const kept = npm.trust;
      npm.trust = [{ id: "trust-p", type: "github", claims: { repository: `${repository.owner}/${repository.name}`, workflow_ref: { file: "pipeline.yml" }, environment: "release" } }];
      const publishes = npm.publishes.length;
      const written = npm.trustRequests;
      try {
        expect((await ask(other.sessionToken, "release")).body.value).toEqual(notOwned(repository));
        expect((await ask(person.sessionToken)).body.value).toMatchObject({ status: "refused", reason: expect.stringContaining("registered for a GitHub Actions environment") });
        for (const environment of ["", "has space", "a/b"]) {
          expect((await ask(person.sessionToken, environment)).body.value).toMatchObject({ status: "refused", reason: expect.stringContaining("is named with 1 to 255") });
        }
        const ready = await ask(person.sessionToken, "release");
        expect(ready.body.value).toEqual({ status: "ready", instanceId: expect.any(String), instance: { packageName } });
        expect(JSON.stringify(ready.body)).not.toContain(NPM_TOKEN);
        // Another environment isn't the publisher npm has, so it has to be written, which npm asks a person for.
        expect((await ask(person.sessionToken, "latest")).body.value).toMatchObject({ status: "passkeyApproval", url: SECOND_FACTOR_PAGE, rpId: "www.npmjs.com" });
        const sibling = await registered(name, "npm-sibling");
        expect((await provisionFor(person.sessionToken, { kind: KIND, instance: { packageName }, repository: sibling, environment: "release" })).body.value)
          .toEqual({ status: "refused", reason: `${packageName} is provisioned for another code repository` });
        expect(npm.publishes.length).toBe(publishes);
        expect(npm.trustRequests).toBe(written);
      } finally {
        npm.trust = kept;
      }
    }, TIMEOUT);

    test("an organization a person creates names them its owner, and an account's own ownership lets it create no managed one", async () => {
      const { name } = await ownedOrganization("record");
      expect((await rowOf(name)).ownerAccountId).toBe(ownerId);
      // `other` owns an organization by now, which doesn't make it an account that may create a managed one.
      expect((await createOrganization(other.sessionToken, `others-second-${run}`, { hosting: "managed" })).body).toMatchObject({ status: "error", errorData: "Managed organizations need billing details, which are coming soon. Create a self-hosted organization meanwhile." });
    }, TIMEOUT);

    test("a deploy records the platform admin as the owner of the registered organizations and of no other, and never over a recorded owner or on a row a person made", async () => {
      for (const name of ["jive-sh", "open-empires"]) expect((await rowOf(name)).ownerAccountId).toBe(ownerId);
      const unregistered = await run_(["bunx", "convex", "run", "organizations:recordRegisteredOwner", JSON.stringify({ organizationName: `ownerless-seeded-${run}` })]);
      expect(unregistered.exitCode).not.toBe(0);
      expect(unregistered.stderr).toContain("is not a registered organization");
      expect((await rowOf(`ownerless-seeded-${run}`)).ownerAccountId).toBeUndefined();

      // The whole table, with open-empires changed, as `convex import` keeps ids: no function can write these rows.
      const all = JSON.parse(await convex(["run", "--inline-query", `return await ctx.db.query("organizations").collect()`])) as Array<Record<string, unknown>>;
      const replace = async (rows: ReadonlyArray<unknown>) => {
        const file = resolve(SERVER_DIR, ".test-home", `organizations-${crypto.randomUUID()}.jsonl`);
        writeFileSync(file, rows.map((row) => `${JSON.stringify(row)}\n`).join(""));
        await convex(["import", "--table", "organizations", "--replace", "--yes", file]);
        rmSync(file);
      };
      const withOpenEmpires = (change: Record<string, unknown>) => all.map((row) => {
        if (row.name !== "open-empires") return row;
        const { ownerAccountId: _owner, ...rest } = row;
        return { ...rest, ...change };
      });
      const record = () => run_(["bunx", "convex", "run", "organizations:recordRegisteredOwner", JSON.stringify({ organizationName: "open-empires" })]);
      try {
        await replace(withOpenEmpires({ ownerAccountId: otherId }));
        expect((await record()).stdout.trim()).toBe("false");
        expect((await rowOf("open-empires")).ownerAccountId).toBe(otherId);

        await replace(withOpenEmpires({ createdByAccountId: otherId }));
        const made = await record();
        expect(made.exitCode).not.toBe(0);
        expect(made.stderr).toContain("was created by a person");
        expect((await rowOf("open-empires")).ownerAccountId).toBeUndefined();

        await replace(withOpenEmpires({}));
        expect((await record()).stdout.trim()).toBe("true");
        expect((await rowOf("open-empires")).ownerAccountId).toBe(ownerId);
      } finally {
        await replace(all);
      }
    }, TIMEOUT);

    test("usage lists only the caller's own organizations", async () => {
      const usage = await new ConvexHttpClient(convexUrl).action(api.organizations.usage, { sessionToken: person.sessionToken });
      expect(usage.some(({ name }) => name === `person-owner-${run}`)).toBe(true);
      // Another account's organization, in Jive's team, and one with no owner.
      await importRows("organizations", [
        { name: `theirs-managed-${run}`, seeded: true, ownerAccountId: otherId, convexServer: { hosting: "managed", url: `http://127.0.0.1:${managementApi.port}/deployment/theirs`, team: CONVEX_TEAM } },
        { name: `ownerless-managed-${run}`, seeded: true, convexServer: { hosting: "managed", url: `http://127.0.0.1:${managementApi.port}/deployment/ownerless`, team: CONVEX_TEAM } },
      ]);
      usageRequests.length = 0;
      const again = await new ConvexHttpClient(convexUrl).action(api.organizations.usage, { sessionToken: person.sessionToken });
      expect(again.map(({ name }) => name)).toEqual(usage.map(({ name }) => name));
      expect(usageRequests).not.toContain("theirs");
      expect(usageRequests).not.toContain("ownerless");
    }, TIMEOUT);
  });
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
