import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { ConvexClient, ConvexHttpClient } from "convex/browser";
import { api } from "../convex/_generated/api";
import { sha256Hex } from "../convex/model/tokens";
import { PLATFORM_ADMIN_FIXTURE, registerAccount, sessionOfPlatformAdmin } from "./support/accounts";
import { createSoftwarePasskey } from "./support/softwareAuthenticator";
import {
  SERVER_DIR,
  TEST_CONNECTION_KEY,
  TIMEOUT,
  convex,
  generateGithubActionsJwks,
  run,
  initLocalDeployment,
  startDevServer,
  stopDevServers,
} from "./support/localBackend";
import { Array as Arr, Option, Schema, Struct } from "effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { fieldsOf, firstOf, lastOf, matched, maybe, nthOf, present, printedFields, printedRows, printedText, refusal } from "./support/calls";
import { optionalField } from "../convex/model/optionalField";
import { orgDomainOf, UUID_PATTERN } from "../convex/model/organizationDomain";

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
  return (typeof bytes === "string" ? Buffer.from(bytes) : Buffer.from(bytes)).toString("base64url");
}

/** The page npm names when it wants a person to answer its second factor, as the fake registry names it. */
const SECOND_FACTOR_PAGE = "https://www.npmjs.com/auth/cli/approve-1";

const npm: {
  readonly packages: Map<string, { readonly maintainers: ReadonlyArray<string>; readonly publishedBy: Array<string> }>;
  readonly publishes: Array<string>;
  trust: Array<{ readonly id: string; readonly type: string; readonly claims: unknown }>;
  trustRequests: number;
  readonly oneTimePasswords: Array<string>;
  /** Every request the registry was sent, as `GET /path`. */
  readonly requests: Array<string>;
} = { packages: new Map(), publishes: [], trust: [], trustRequests: 0, oneTimePasswords: [], requests: [] };
/** The publisher a request asks npm to trust: the first of its list. */
const publisherIn = async (request: Request) => firstOf(decodePublishers(await request.json()));
const decodePublishers = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ type: Schema.String, claims: Schema.Unknown })));

/** What the server asks Convex's Management API to make. */
const DeployKeyRequest = Schema.Struct({ name: Schema.String, expiresAt: Schema.Number, allowedActions: Schema.Array(Schema.String) });
const decodeDeployKey = Schema.decodeUnknownSync(DeployKeyRequest);
const decodeProject = Schema.decodeUnknownSync(Schema.Struct({ projectName: Schema.String }));
const decodeDeployment = Schema.decodeUnknownSync(
  Schema.Struct({ type: Schema.String, reference: Schema.String, region: Schema.String, isDefault: Schema.Boolean }),
);

/** Convex's Management API as the fake serves it: Jive's team and its token, its projects, deployments and minted keys. */
const CONVEX_TEAM = 4242;
const CONVEX_TEAM_TOKEN = "convex-team-test-token";
const TEAM_OF_TOKEN = new Map([[CONVEX_TEAM_TOKEN, CONVEX_TEAM]]);
interface Deployment {
  readonly projectId: number;
  readonly name: string;
  readonly deploymentType: string;
  readonly deploymentUrl: string;
  readonly kind: string;
}
const convexCloud: {
  loseProjectResponse: boolean;
  loseDeploymentResponse: boolean;
  refuseDeploymentList: boolean;
  refuseDeployment: boolean;
  projectCreates: number;
  deploymentCreates: number;
  /** What every call is answered with instead, when a test asks for it. */
  maybeNotJson: Option.Option<string>;
  projects: Array<{ readonly id: number; readonly slug: string; readonly team: number }>;
  deployments: Array<Deployment>;
  readonly deployKeys: Array<typeof DeployKeyRequest.Type & { readonly deployment: string; readonly value: string }>;
  unauthorized: number;
} = {
  loseProjectResponse: false,
  loseDeploymentResponse: false,
  refuseDeploymentList: false,
  refuseDeployment: false,
  projectCreates: 0,
  deploymentCreates: 0,
  maybeNotJson: Option.none(),
  /** This server's own project and deployment are there from the start, as in production. */
  projects: [{ id: 1, slug: "jive-server", team: CONVEX_TEAM }],
  deployments: ["d-jive-server", "d-jive-server-second"].map((name) => ({
    projectId: 1,
    name,
    deploymentType: "prod",
    deploymentUrl: `https://${name.slice(2)}.convex.cloud`,
    kind: "cloud",
  })),
  deployKeys: [],
  unauthorized: 0,
};
/** Each deployment asked for its usage, by name. */
let snapshotUsage = 340;
const snapshotWaiting = 2;
const usageRequests: Array<string> = [];
let managementApi: ReturnType<typeof Bun.serve>;

let signingKey: CryptoKey;
let otherSigningKey: CryptoKey;
let registry: ReturnType<typeof Bun.serve>;
let convexUrl: string;
/** The package whose publisher npm records, and answers too late. */
let maybeHeldPackage: Option.Option<string> = Option.none();

/** `without` names the claims it leaves out. */
async function idToken(claims: Record<string, unknown>, key = signingKey, without: ReadonlyArray<string> = []): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: "RS256", typ: "JWT", kid: "test-key" };
  const all = {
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
  const payload = Object.fromEntries(Object.entries(all).filter(([name]) => !without.includes(name)));
  const signingInput = `${base64Url(JSON.stringify(header))}.${base64Url(JSON.stringify(payload))}`;
  const signature = new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(signingInput)));
  return `${signingInput}.${base64Url(signature)}`;
}

/** One function over Convex's HTTP API, with `bearer` as the Authorization token when given. */
/** The whole of an answer of Convex's, with the fields the tests read by name. */
const answerIn = (answer: Readonly<Record<string, unknown>>) => ({
  ...answer,
  status: answer["status"],
  value: answer["value"],
  errorData: answer["errorData"],
  logLines: answer["logLines"],
});

async function callAction(path: string, args: Record<string, unknown>, maybeBearer: Option.Option<string> = Option.none()) {
  const response = await fetch(`${convexUrl}/api/action`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...optionalField(
        "authorization",
        Option.map(maybeBearer, (bearer) => `Bearer ${bearer}`),
      ),
    },
    body: JSON.stringify({ path, args, format: "json" }),
  });
  return { httpStatus: response.status, body: answerIn(fieldsOf(await response.json())) };
}

/** Signs the job in with its ID token as the bearer, as jive-abstract-library does. */
const signIn = (token: string) => callAction("pipelineSessions:signIn", {}, Option.some(token));

const decodeSignedIn = Schema.decodeUnknownSync(Schema.Struct({ sessionToken: Schema.String, expiresAt: Schema.Number }));

/** The session token of a deploy job whose ID token carries `claims` over the defaults. */
async function signedIn(claims: Record<string, unknown>): Promise<string> {
  const { body } = await signIn(await idToken(claims));
  expect(body).toMatchObject({ status: "success", value: { status: "signedIn" } });
  return decodeSignedIn(body.value).sessionToken;
}

const KIND = "connector-package-registry";

/** `provision` by its bare path, the default export of convex/provision.ts, as the jive CLI calls it. */
const provision = (sessionToken: string, input: Readonly<Record<string, unknown>> = {}) =>
  callAction("provision", { sessionToken, kind: KIND, instance: { packageName: PACKAGE }, ...input });

/** `packages:provision`, which jive-abstract-library 0.8.0 calls until it moves to the CLI. */
const packagesProvision = (sessionToken: string) => callAction("packages:provision", { sessionToken, registry: "npm", packageName: PACKAGE });

/** The registered repository's organization uses the npm connector for packages. */
const configureNpm = (organizationName: string) =>
  convex([
    "run",
    "seed:resourceImplementation",
    JSON.stringify({
      organizationName,
      kind: KIND,
      implementation: "jive-connector-package-registry-npm",
    }),
  ]);

/** Connects a browser-signed-in npm session on `packageRegistryNpm`, which carries `sessionExpiresAt`. */
const connectNpmSession = async (organization: string, expiresAt = Date.now() + 2 * 60 * 60 * 1000) =>
  printedFields(
    await convex([
      "run",
      "--component",
      "packageRegistryNpm",
      "connection:connect",
      JSON.stringify({
        organization,
        reach: ["*"],
        requested: [
          { provider: "package-registry", resourceType: "organization" },
          { provider: "package-registry", resourceType: "package" },
        ],
        blob: JSON.stringify({ token: NPM_TOKEN, endable: false, sessionExpiresAt: expiresAt }),
      }),
    ]),
  );

const decodeSeeded = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ organizationId: Schema.String })));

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
      const authorized = Option.contains(Option.fromNullOr(request.headers.get("authorization")), `Bearer ${NPM_TOKEN}`);
      const maybeOtp = Option.fromNullOr(request.headers.get("npm-otp"));
      npm.oneTimePasswords.push(...Option.toArray(maybeOtp));
      // npm's answer to a write sent with `npm-auth-type: web` and no one-time password: its page for a person.
      const challenge = () =>
        Response.json(
          { authUrl: SECOND_FACTOR_PAGE, doneUrl: "https://registry.npmjs.org/-/v1/done?authId=1" },
          { status: 401, headers: { "www-authenticate": "OTP" } },
        );
      if (url.pathname === "/-/whoami") return authorized ? Response.json({ username: "jive-test-account" }) : new Response("no", { status: 401 });
      const maybeTrust = matched(url.pathname, /^\/-\/package\/([^/]+)\/trust\/?([^/]*)$/);
      if (Option.isSome(maybeTrust)) {
        const packageName = decodeURIComponent(firstOf(maybeTrust.value));
        if (!authorized) return new Response("no", { status: 401 });
        if (request.method === "GET") return Response.json(npm.trust);
        if (request.method === "POST" && Option.exists(maybeHeldPackage, (held) => held === packageName)) {
          const config = await publisherIn(request);
          npm.trust.push({ id: "accepted-during-timeout", ...config });
          npm.trustRequests += 1;
          maybeHeldPackage = Option.none();
          await Bun.sleep(35_000);
          return Response.json([config]);
        }
        if (Option.isNone(maybeOtp)) return challenge();
        if (request.method === "DELETE") {
          npm.trust = npm.trust.filter((config) => config.id !== decodeURIComponent(lastOf(maybeTrust.value)));
          return HttpServerResponse.toWeb(HttpServerResponse.empty({ status: 204 }));
        }
        npm.trustRequests += 1;
        const config = await publisherIn(request);
        npm.trust.push({ id: `trust-${npm.trustRequests}`, ...config });
        return Response.json([config]);
      }
      const name = decodeURIComponent(url.pathname.slice(1));
      if (request.method === "GET") {
        const maybeRecord = Option.fromUndefinedOr(npm.packages.get(name));
        if (Option.isNone(maybeRecord)) return Response.json({ error: "Not found" }, { status: 404 });
        const { maintainers, publishedBy } = maybeRecord.value;
        const versions = Object.fromEntries(
          publishedBy.map((oidcConfigId, index) => [`0.0.${index + 1}`, { _npmUser: { name: "GitHub Actions", trustedPublisher: { oidcConfigId } } }]),
        );
        return Response.json({ name, maintainers: maintainers.map((maintainer) => ({ name: maintainer })), versions });
      }
      if (request.method === "PUT") {
        if (!authorized) return new Response("no", { status: 401 });
        if (Option.isNone(maybeOtp)) return challenge();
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
      const maybeUsage = matched(new URL(request.url).pathname, /^\/deployment\/([^/]+)\/api\/v1\/get_current_usage$/);
      if (Option.isSome(maybeUsage)) {
        const deployment = firstOf(maybeUsage.value);
        usageRequests.push(deployment);
        if (deployment.startsWith("broken")) return new Response("internal detail", { status: 500 });
        if (!Option.contains(Option.fromNullOr(request.headers.get("authorization")), `Convex ${CONVEX_TEAM_TOKEN}`))
          return new Response("unauthorized", { status: 401 });
        return Response.json({
          seedStatus: "complete",
          metrics: {
            functionCalls: { unit: "calls", usage: { current_day: 12, current_month: snapshotUsage } },
            databaseStorage: { unit: "GB", usage: { current_day: 0.01, current_month: 0.02 } },
            aiGatewaySpend: { unit: "dollars", usage: { current_day: 0.5, current_month: 1.25 } },
          },
        });
      }
      if (/^\/deployment\/([^/]+)\/api\/v1\/list_usage_limits$/.test(new URL(request.url).pathname)) {
        if (!Option.contains(Option.fromNullOr(request.headers.get("authorization")), `Convex ${CONVEX_TEAM_TOKEN}`))
          return new Response("unauthorized", { status: 401 });
        return Response.json({ usageLimits: [] });
      }
      if (/^\/deployment\/([^/]+)\/api\/v1\/create_usage_limit$/.test(new URL(request.url).pathname)) {
        if (!Option.contains(Option.fromNullOr(request.headers.get("authorization")), `Convex ${CONVEX_TEAM_TOKEN}`))
          return new Response("unauthorized", { status: 401 });
        const input = fieldsOf(await request.json());
        return Response.json({ usageLimit: { id: crypto.randomUUID(), ...input } });
      }
      if (/^\/deployment\/([^/]+)\/api\/query$/.test(new URL(request.url).pathname)) {
        if (!Option.contains(Option.fromNullOr(request.headers.get("authorization")), `Convex ${CONVEX_TEAM_TOKEN}`))
          return new Response("unauthorized", { status: 401 });
        return Response.json({
          status: "success",
          value:
            fieldsOf(await request.json())["path"] === "_system/cli/modules:apiSpec"
              ? [{ identifier: "workflows.js:installedWorkflows" }]
              : [{ name: "refine", registered: { version: 1, queued: snapshotWaiting, inSteps: 1, ends: [{ end: "Done", tasks: 3 }] } }],
        });
      }
      const maybeTeam = Option.flatMapNullishOr(Option.fromNullOr(request.headers.get("authorization")), (authorization) =>
        TEAM_OF_TOKEN.get(authorization.replace(/^Bearer /, "")),
      );
      if (Option.isNone(maybeTeam)) {
        convexCloud.unauthorized += 1;
        return new Response("unauthorized", { status: 401 });
      }
      const team = maybeTeam.value;
      if (Option.isSome(convexCloud.maybeNotJson)) return new Response(convexCloud.maybeNotJson.value, { status: 200 });
      const path = new URL(request.url).pathname;
      if (path === "/token_details") return Response.json({ type: "teamToken", teamId: team, id: 1, name: "test", createTime: 0 });
      const maybeProject = matched(path, /^\/teams\/(\d+)\/projects\/([^/]+)$/);
      if (Option.isSome(maybeProject)) {
        const asked = `${firstOf(maybeProject.value)}/${decodeURIComponent(lastOf(maybeProject.value))}`;
        const maybeFound = Arr.findFirst(convexCloud.projects, (candidate) => candidate.team === team && `${team}/${candidate.slug}` === asked);
        return Option.match(maybeFound, {
          onNone: () => Response.json({ code: "ProjectNotFound" }, { status: 404 }),
          onSome: ({ id, slug }) => Response.json({ id, slug, teamId: team }),
        });
      }
      if (path === `/teams/${team}/create_project`) {
        convexCloud.projectCreates += 1;
        const created = { id: convexCloud.projects.length + 1, slug: decodeProject(await request.json()).projectName, team };
        convexCloud.projects.push(created);
        if (convexCloud.loseProjectResponse) {
          convexCloud.loseProjectResponse = false;
          return Response.json({ lost: true });
        }
        return Response.json({ id: created.id, slug: created.slug, projectId: created.id });
      }
      const maybeDeployments = matched(path, /^\/projects\/(\d+)\/(list_deployments|create_deployment)$/);
      if (Option.isSome(maybeDeployments)) {
        const projectId = Number(firstOf(maybeDeployments.value));
        if (lastOf(maybeDeployments.value) === "list_deployments") {
          if (convexCloud.refuseDeploymentList) {
            convexCloud.refuseDeploymentList = false;
            return new Response("unavailable", { status: 503 });
          }
          return Response.json(convexCloud.deployments.filter((d) => d.projectId === projectId));
        }
        convexCloud.deploymentCreates += 1;
        if (convexCloud.refuseDeployment) {
          convexCloud.refuseDeployment = false;
          return new Response("unavailable", { status: 503 });
        }
        const name = `happy-otter-${100 + convexCloud.deployments.length}`;
        const { type, ...asked } = decodeDeployment(await request.json());
        const created = { projectId, name, deploymentType: type, deploymentUrl: `${managementApi.url.origin}/deployment/${name}`, kind: "cloud", ...asked };
        convexCloud.deployments.push(created);
        if (convexCloud.loseDeploymentResponse) {
          convexCloud.loseDeploymentResponse = false;
          return Response.json({ lost: true });
        }
        return Response.json(created);
      }
      const maybeDeployKey = matched(path, /^\/deployments\/([^/]+)\/create_deploy_key$/);
      if (Option.isSome(maybeDeployKey)) {
        const deployment = firstOf(maybeDeployKey.value);
        const value = `prod:${deployment}|${crypto.randomUUID()}`;
        convexCloud.deployKeys.push({ deployment, ...decodeDeployKey(await request.json()), value });
        return Response.json({ deployKey: value });
      }
      return new Response("Not found", { status: 404 });
    },
  });

  await initLocalDeployment({
    GITHUB_ACTIONS_JWKS: trusted.jwks,
    WEBSITE_DOMAIN: "jive.sh",
    CONNECTION_KEY: TEST_CONNECTION_KEY,
    NPM_REGISTRY_URL: registry.url.origin,
    CONVEX_MANAGEMENT_API_URL: managementApi.url.origin,
    CONVEX_TEAM_ACCESS_TOKEN: CONVEX_TEAM_TOKEN,
    CONVEX_TEAM_ID: String(CONVEX_TEAM),
    NPM_TOKEN: JIVE_SH_NPM_TOKEN,
  });

  convexUrl = (await startDevServer()).url;

  const { organizationId: testOrganization } = decodeSeeded(
    await convex(["run", "seed:organizationWithRepository", JSON.stringify({ organizationName: "jive-test", repository: REPOSITORY })]),
  );
  await configureNpm("jive-test");

  // Existing registered organizations arrive with targets; a server release must never allocate replacements.
  for (const organizationName of ["jive-sh", "open-empires"]) {
    const organizationId = await convex(["run", "seed:organization", JSON.stringify({ organizationName })]);
    const projectId = convexCloud.projects.length + 1;
    convexCloud.projects.push({ id: projectId, slug: organizationName, team: CONVEX_TEAM });
    const name = `existing-${organizationName}`;
    const deploymentUrl = `${managementApi.url.origin}/deployment/${name}`;
    convexCloud.deployments.push({ projectId, name, deploymentType: "prod", deploymentUrl, kind: "cloud" });
    await convex([
      "run",
      "organizations:recordConvexServer",
      JSON.stringify({ organizationId: printedText(organizationId), convexServer: { hosting: "managed", url: deploymentUrl, team: CONVEX_TEAM } }),
    ]);
  }

  // Connected as a browser-signed-in npm session (`sessionExpiresAt` present), checking the token against the fake
  // registry's /-/whoami.
  expect(await connectNpmSession(testOrganization)).toMatchObject({ status: "connected" });
  expect(npm.oneTimePasswords).toEqual([]);
}, TIMEOUT);

afterAll(async () => {
  await stopDevServers();
  registry.stop(true);
  managementApi.stop(true);
});

describe("signing a pipeline in", () => {
  test(
    "a call without an ID token is refused",
    async () => {
      expect(await callAction("pipelineSessions:signIn", {})).toMatchObject({
        body: { status: "success", value: { status: "refused", reason: expect.stringContaining("no GitHub Actions ID token") } },
      });
    },
    TIMEOUT,
  );

  test(
    "a token for another audience, or signed by a key the deployment does not trust, is rejected by Convex",
    async () => {
      for (const token of [await idToken({ aud: "https://example.com" }), await idToken({}, otherSigningKey)]) {
        const { body } = await signIn(token);
        expect(body).not.toMatchObject({ status: "success" });
      }
    },
    TIMEOUT,
  );

  test(
    "a job of a repository nobody registered is refused",
    async () => {
      expect(await signIn(await idToken({ repository_id: "1" }))).toMatchObject({
        body: { value: { status: "refused", reason: expect.stringContaining("is not a code repository registered with Jive") } },
      });
    },
    TIMEOUT,
  );

  test(
    "a pull request's job, or a job outside a deploy environment, is refused",
    async () => {
      expect(await signIn(await idToken({ event_name: "pull_request" }))).toMatchObject({
        body: { value: { status: "refused", reason: expect.stringContaining("pull_request") } },
      });
      expect(await signIn(await idToken({}, signingKey, ["environment"]))).toMatchObject({
        body: { value: { status: "refused", reason: expect.stringContaining("no GitHub Actions environment") } },
      });
    },
    TIMEOUT,
  );

  test(
    "a deploy job of the registered repository gets a session token for an hour, stored only as its hash, deleted when it expires",
    async () => {
      const before = Date.now();
      const { body } = await signIn(await idToken({}));
      // Read before toMatchObject: Bun's writes an asymmetric matcher into the object it checks.
      const { sessionToken, expiresAt } = decodeSignedIn(body.value);
      expect(body).toMatchObject({ status: "success", value: { status: "signedIn" } });
      expect(sessionToken).toMatch(/^jive_[A-Za-z0-9_-]{43}$/);
      expect(expiresAt - before).toBeGreaterThan(59 * 60 * 1000);
      expect(expiresAt - Date.now()).toBeLessThanOrEqual(60 * 60 * 1000);

      const stored = await convex([
        "run",
        "--inline-query",
        `return await ctx.db.query("pipelineSessions").withIndex("by_creation_time").order("desc").take(256)`,
      ]);
      expect(stored).toContain("tokenHash");
      expect(stored).not.toContain(sessionToken);
      const scheduled = await convex([
        "run",
        "--inline-query",
        `return (await ctx.db.system.query("_scheduled_functions").withIndex("by_creation_time").order("desc").take(256)).filter((job) => job.name.startsWith("pipelineSessions"))`,
      ]);
      expect(scheduled).toContain(`"scheduledTime": ${expiresAt}`);
    },
    TIMEOUT,
  );

  test(
    "provisioning refuses a made-up token, a person naming no pipeline or one they don't own, and a pipeline session once it is deleted",
    async () => {
      const noSession = () => ({
        body: {
          value: { status: "refused", reason: "the session token opens no live session; sign in with `jive login`, or a deploy job with `jive login --cicd`" },
        },
      });
      expect(await provision("jive_not-a-token")).toMatchObject(noSession());

      const person = await registerAccount(new ConvexHttpClient(convexUrl), await createSoftwarePasskey("jive.sh"));
      expect(await provision(person.sessionToken)).toMatchObject({
        body: { value: { status: "refused", reason: expect.stringContaining("a person names the pipeline they provision for") } },
      });
      const named = {
        sessionToken: person.sessionToken,
        kind: KIND,
        instance: { packageName: PACKAGE },
        pipeline: { repository: { owner: REPOSITORY.owner, name: REPOSITORY.name }, environment: "latest" },
      };
      expect(await callAction("provision", named)).toMatchObject({
        body: {
          value: { status: "refused", reason: "chaine-dance/jive-test-package is not a code repository registered to an organization this account owns" },
        },
      });

      const sessionToken = await signedIn({});
      const rows = printedRows(
        await convex([
          "run",
          "--inline-query",
          `return (await ctx.db.query("pipelineSessions").withIndex("by_creation_time").order("desc").take(256)).map(({ _id }) => ({ _id }))`,
        ]),
      );
      for (const { _id: id } of rows) await convex(["run", "pipelineSessions:deleteSession", JSON.stringify({ id })]);
      expect(await provision(sessionToken)).toMatchObject(noSession());
    },
    TIMEOUT,
  );

  test(
    "a pipeline's session token opens no person's session",
    async () => {
      const client = new ConvexHttpClient(convexUrl);
      expect(await refusal(client.query(api.keychain.list, { sessionToken: await signedIn({}) }))).toContain("no live session");
    },
    TIMEOUT,
  );
});

describe("provisioning", () => {
  test(
    "a new package answers passkeyApproval with only npm's second-factor page, publishing nothing",
    async () => {
      expect(await provision(await signedIn({}))).toEqual({
        httpStatus: 200,
        body: expect.objectContaining({
          status: "success",
          value: {
            status: "passkeyApproval",
            reason: `npm asks for its security key to publish ${PACKAGE}'s placeholder`,
            url: SECOND_FACTOR_PAGE,
            rpId: "www.npmjs.com",
          },
        }),
      });
      expect(npm.publishes).toEqual([]);
      expect(npm.oneTimePasswords).toEqual([]);
    },
    TIMEOUT,
  );

  test(
    "packages:provision answers the same as refused, naming npm's page",
    async () => {
      expect((await packagesProvision(await signedIn({}))).body.value).toEqual({
        status: "refused",
        reason: `npm asks for its security key to publish ${PACKAGE}'s placeholder: ${SECOND_FACTOR_PAGE}`,
      });
    },
    TIMEOUT,
  );

  test(
    "a package the account maintains, whose publisher for pipeline.yml and the environment has published, is ready with no write to npm, with the same instanceId every time",
    async () => {
      npm.packages.set(PACKAGE, { maintainers: ["jive-test-account"], publishedBy: ["trust-1"] });
      npm.trust = [
        {
          id: "trust-1",
          type: "github",
          claims: { repository: "chaine-dance/jive-test-package", workflow_ref: { file: "pipeline.yml" }, environment: "latest" },
        },
      ];
      const first = (await provision(await signedIn({}))).body.value;
      const again = (await provision(await signedIn({}))).body.value;
      // Compared before toMatchObject: Bun's writes an asymmetric matcher into the object it checks.
      expect(again).toEqual(first);
      expect(first).toMatchObject({ status: "ready", instanceId: expect.any(String), instance: { packageName: PACKAGE } });
      expect(await packagesProvision(await signedIn({}))).toMatchObject({ body: { value: { status: "ready" } } });
      expect(npm.publishes).toEqual([]);
      expect(npm.trustRequests).toBe(0);
      expect(npm.oneTimePasswords).toEqual([]);
    },
    TIMEOUT,
  );

  test(
    "the signed deploy of an organization without a legacy npm key uses its own live browser session",
    async () => {
      const organizationName = "native-npm-fixture";
      const repository = { repositoryId: "901001", repositoryOwnerId: "901002", owner: organizationName, name: "package" };
      const { organizationId } = decodeSeeded(await convex(["run", "seed:organizationWithRepository", JSON.stringify({ organizationName, repository })]));
      await configureNpm(organizationName);
      const repo = repository.owner + "/" + repository.name;
      const deploy = () =>
        signedIn({
          sub: "repo:" + repo + ":environment:latest",
          repository: repo,
          repository_id: repository.repositoryId,
          repository_owner_id: repository.repositoryOwnerId,
          workflow_ref: repo + "/.github/workflows/pipeline.yml@refs/heads/main",
        });
      const connect = (expiresAt: number) => connectNpmSession(organizationId, expiresAt);
      const packageName = PACKAGE + "-native";
      const previousTrust = npm.trust;
      npm.packages.set(packageName, { maintainers: ["jive-test-account"], publishedBy: ["trust-native"] });
      npm.trust = [{ id: "trust-native", type: "github", claims: { repository: repo, workflow_ref: { file: "pipeline.yml" }, environment: "latest" } }];
      try {
        const connected = await connect(Date.now() + 600_000);
        expect(connected).toMatchObject({ status: "connected" });
        expect((await provision(await deploy(), { instance: { packageName } })).body.value).toMatchObject({ status: "ready", instance: { packageName } });
        expect(await connect(Date.now() - 1)).toMatchObject({ status: "connected", connection: connected["connection"] });
        expect((await provision(await deploy(), { instance: { packageName } })).body.value).toEqual({
          status: "refused",
          reason: "This npm session expired. Reconnect npm in Jive.",
        });
      } finally {
        npm.packages.delete(packageName);
        npm.trust = previousTrust;
      }
    },
    TIMEOUT,
  );

  test(
    "another deploy job's claim answers inProgress, and the package provisions once it is released",
    async () => {
      await convex([
        "run",
        "--component",
        "packageRegistryNpm",
        "resource:claim",
        JSON.stringify({ packageName: PACKAGE, holder: "another-job", expiresInMs: 60_000 }),
      ]);
      expect((await provision(await signedIn({}))).body.value).toEqual({ status: "inProgress", retryAfterSeconds: 10 });
      expect(await packagesProvision(await signedIn({}))).toMatchObject({ body: { value: { status: "inProgress" } } });
      await convex(["run", "--component", "packageRegistryNpm", "resource:release", JSON.stringify({ packageName: PACKAGE, holder: "another-job" })]);
      expect(await provision(await signedIn({}))).toMatchObject({ body: { value: { status: "ready" } } });
    },
    TIMEOUT,
  );

  test(
    "a timed-out registration can be reconciled by the same repository",
    async () => {
      const name = PACKAGE + "-retry";
      const previousTrust = npm.trust;
      const previousRequests = npm.trustRequests;
      npm.packages.set(name, { maintainers: ["jive-test-account"], publishedBy: [] });
      npm.trust = [];
      maybeHeldPackage = Option.some(name);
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
        maybeHeldPackage = Option.none();
        npm.trust = previousTrust;
        npm.trustRequests = previousRequests;
      }
    },
    TIMEOUT,
  );

  test(
    "another repository asking for the same package name is refused",
    async () => {
      await convex([
        "run",
        "seed:organizationWithRepository",
        JSON.stringify({
          organizationName: "jive-test",
          repository: { repositoryId: "900003", repositoryOwnerId: REPOSITORY.repositoryOwnerId, owner: "chaine-dance", name: "impostor" },
        }),
      ]);
      expect((await provision(await signedIn({ repository_id: "900003", repository: "chaine-dance/impostor" }))).body.value).toEqual({
        status: "refused",
        reason: `${PACKAGE} is provisioned for another code repository`,
      });
    },
    TIMEOUT,
  );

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
    const kept = async () =>
      await Promise.all(
        ["packages", "provisioningClaims"].map((table) =>
          convex([
            "run",
            "--component",
            "packageRegistryNpm",
            "--inline-query",
            `return await ctx.db.query("${table}").withIndex("by_creation_time").take(256)`,
          ]),
        ),
      );

    test.each([
      {
        caller: "provision",
        call: async (sessionToken: string, packageName: string) => (await provision(sessionToken, { instance: { packageName } })).body.value,
      },
      {
        caller: "packages:provision",
        call: async (sessionToken: string, packageName: string) =>
          (await callAction("packages:provision", { sessionToken, registry: "npm", packageName })).body.value,
      },
    ])(
      "is refused by $caller before npm is asked or anything is stored",
      async ({ call }) => {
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
      },
      TIMEOUT,
    );
  });

  test(
    "a job on an unprotected branch signs in but may not provision a package",
    async () => {
      expect((await provision(await signedIn({ ref_protected: "false" }))).body.value).toEqual({
        status: "refused",
        reason: "the job runs on refs/heads/main, an unprotected branch or tag; protect it on GitHub to let it provision",
      });
      expect((await packagesProvision(await signedIn({ ref_protected: "false" }))).body.value).toMatchObject({
        status: "refused",
        reason: expect.stringContaining("an unprotected branch or tag"),
      });
    },
    TIMEOUT,
  );

  test(
    "an unknown kind, or an instance that isn't { packageName }, is refused",
    async () => {
      const sessionToken = await signedIn({});
      expect((await provision(sessionToken, { kind: "connector-chat" })).body.value).toEqual({
        status: "refused",
        reason: '"connector-chat" is not a resource kind Jive knows; it knows connector-package-registry, convex-deployment',
      });
      expect((await provision(sessionToken, { instance: { name: PACKAGE } })).body.value).toMatchObject({
        status: "refused",
        reason: expect.stringContaining("a connector-package-registry instance is { packageName }"),
      });
    },
    TIMEOUT,
  );

  test(
    "an organization with no implementation configured for the kind is refused, then one with no npm connection",
    async () => {
      // A new organization each run: the local deployment keeps what earlier runs configured.
      const stamp = Date.now();
      const organizationName = `other-org-${stamp}`;
      const other = { repositoryId: `${stamp}1`, repositoryOwnerId: `${stamp}2`, owner: organizationName, name: "app" };
      await convex(["run", "seed:organizationWithRepository", JSON.stringify({ organizationName, repository: other })]);
      const otherJob = { repository_id: other.repositoryId, repository_owner_id: other.repositoryOwnerId, repository: `${organizationName}/app` };
      expect((await provision(await signedIn(otherJob))).body.value).toEqual({
        status: "refused",
        reason: `the organization ${organizationName} has no implementation configured for connector-package-registry`,
      });
      await configureNpm(organizationName);
      expect((await provision(await signedIn(otherJob))).body.value).toEqual({
        status: "refused",
        reason: `the organization ${organizationName} has not connected an npm account to Jive`,
      });
    },
    TIMEOUT,
  );

  test(
    "an implementation that isn't installed, or a kind that doesn't exist, cannot be configured",
    async () => {
      const configure = (kind: string, implementation: string) =>
        run(["bunx", "convex", "run", "seed:resourceImplementation", JSON.stringify({ organizationName: "jive-test", kind, implementation })]);
      expect((await configure(KIND, "jive-connector-package-registry-jsr")).stderr).toContain(
        "is not an installed implementation of connector-package-registry",
      );
      expect((await configure("connector-chat", "jive-connector-chat-slack")).stderr).toContain("is not a resource kind this server knows");
    },
    TIMEOUT,
  );

  test(
    "a connection request is spent by its first use",
    async () => {
      const { requestId } = printedFields(await convex(["run", "connections:openNpmConnectionRequest", JSON.stringify({ organizationName: "jive-test" })]));
      const complete = () =>
        fetch(`${convexUrl}/api/action`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ path: "connections:completeNpmConnection", args: { requestId, token: NPM_TOKEN }, format: "json" }),
        }).then((response) => response.json());
      expect(await complete()).toMatchObject({ status: "success" });
      expect(await complete()).toMatchObject({ status: "error", errorMessage: expect.stringContaining("unknown, already used or expired") });
    },
    TIMEOUT,
  );

  test(
    "the npm token is stored sealed in accountKeys and packageRegistryNpm, never in the clear",
    async () => {
      const stored = await convex([
        "run",
        "--component",
        "accountKeys",
        "--inline-query",
        `return await ctx.db.query("npmConnections").withIndex("by_creation_time").take(256)`,
      ]);
      expect(stored).toContain("sealedToken");
      expect(stored).not.toContain(NPM_TOKEN);
      const storedSessions = await convex([
        "run",
        "--component",
        "packageRegistryNpm",
        "--inline-query",
        `return await ctx.db.query("connections").withIndex("by_creation_time").take(256)`,
      ]);
      expect(storedSessions).toContain("sealed");
      expect(storedSessions).not.toContain(NPM_TOKEN);
    },
    TIMEOUT,
  );
});

/** `run`, under a name the next describe doesn't shadow with its run id. */
const run_ = run;

describe("organizations and their Convex servers", () => {
  const KIND_CONVEX = "convex-deployment";
  const run = Date.now().toString(36);
  const numericHashOf = (text: string): string => {
    let hash = 2166136261n;
    for (let i = 0; i < text.length; i += 1) {
      hash ^= BigInt(text.charCodeAt(i));
      hash = (hash * 16777619n) & 0xffffffffffffffffn;
    }
    return String((hash % 8_000_000_000n) + 1_000_000_000n);
  };
  const defaultRepositoryFor = (name: string) => {
    const owner = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/.test(name) ? name : "test-owner";
    return {
      owner,
      name: `${owner}-organization`,
      immutableId: numericHashOf(`repo:${run}:${name}`),
      ownerImmutableId: numericHashOf(`owner:${run}:${name}`),
    };
  };
  const provisionServer = (sessionToken: string, name: string) => provision(sessionToken, { kind: KIND_CONVEX, instance: { name } });
  const createOrganization = (
    sessionToken: string,
    name: string,
    convexServer: unknown,
    repository: { owner: string; name: string; immutableId: string; ownerImmutableId: string } = defaultRepositoryFor(name),
  ) => callAction("organizations:create", { sessionToken, name, convexServer, repository });
  test(
    "managed allocation fence: both registered names refuse create and preserve their existing deployments",
    async () => {
      const projects = convexCloud.projectCreates;
      const deployments = convexCloud.deploymentCreates;
      for (const name of ["jive-sh", "open-empires"]) {
        const organizationId = await organizationIdOf(name);
        const readTarget = async () => await convex(["run", "organizations:convexServerOf", JSON.stringify({ organizationId })]);
        const original = await readTarget();
        expect(original).toContain(`/deployment/existing-${name}"`);
        expect((await createOrganization(person.sessionToken, name, { hosting: "managed" })).body).toMatchObject({
          status: "error",
          errorData: `An organization named ${name} already exists.`,
        });
        expect(await readTarget()).toEqual(original);
      }
      expect(convexCloud.projectCreates).toBe(projects);
      expect(convexCloud.deploymentCreates).toBe(deployments);
    },
    TIMEOUT,
  );
  test(
    "managed allocation fence: concurrency and completed retries allocate only once",
    async () => {
      const name = `fence-concurrent-${run}`;
      const projects = convexCloud.projectCreates;
      const deployments = convexCloud.deploymentCreates;
      const replies = await Promise.all(Array.from({ length: 6 }, () => createOrganization(person.sessionToken, name, { hosting: "managed" })));
      expect(replies.some((reply) => reply.body.status === "success")).toBe(true);
      const retry = await createOrganization(person.sessionToken, name, { hosting: "managed" });
      expect({ replies: replies.map(({ body }) => body), retry: retry.body }).toMatchObject({ retry: { status: "success" } });
      expect(convexCloud.projectCreates - projects).toBe(1);
      expect(convexCloud.deploymentCreates - deployments).toBe(1);
    },
    TIMEOUT,
  );

  test(
    "managed allocation fence: unknown project response never adopts a slug or allocates again",
    async () => {
      const name = `fence-project-${run}`;
      convexCloud.loseProjectResponse = true;
      const projects = convexCloud.projectCreates;
      expect((await createOrganization(person.sessionToken, name, { hosting: "managed" })).body.status).toBe("error");
      expect((await createOrganization(person.sessionToken, name, { hosting: "managed" })).body.status).toBe("error");
      expect(convexCloud.projectCreates - projects).toBe(1);
      expect(convexCloud.deployments.some((d) => d.projectId === Option.getOrThrow(Arr.findFirst(convexCloud.projects, (p) => p.slug === name)).id)).toBe(
        false,
      );
    },
    TIMEOUT,
  );

  test(
    "managed allocation fence: a lost deployment response recovers the proven project's target",
    async () => {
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
    },
    TIMEOUT,
  );

  test(
    "managed allocation fence: retries resume a recorded project before the deployment request",
    async () => {
      const name = `fence-recorded-project-${run}`;
      convexCloud.refuseDeploymentList = true;
      const projects = convexCloud.projectCreates;
      const deployments = convexCloud.deploymentCreates;
      expect((await createOrganization(person.sessionToken, name, { hosting: "managed" })).body.status).toBe("error");
      expect(convexCloud.projectCreates - projects).toBe(1);
      expect(convexCloud.deploymentCreates - deployments).toBe(0);
      const selfHosted = await createOrganization(person.sessionToken, name, {
        hosting: "selfHosted",
        url: "https://self-hosted.example",
        adminKey: "fake-key",
      });
      expect(selfHosted.body.status).toBe("error");
      const replies = await Promise.all(Array.from({ length: 4 }, () => createOrganization(person.sessionToken, name, { hosting: "managed" })));
      expect(replies.some((reply) => reply.body.status === "success")).toBe(true);
      expect(convexCloud.projectCreates - projects).toBe(1);
      expect(convexCloud.deploymentCreates - deployments).toBe(1);
    },
    TIMEOUT,
  );

  test(
    "managed allocation fence: a project with an uncertain missing deployment never reallocates",
    async () => {
      const name = `fence-pending-${run}`;
      convexCloud.refuseDeployment = true;
      const deployments = convexCloud.deploymentCreates;
      expect((await createOrganization(person.sessionToken, name, { hosting: "managed" })).body.status).toBe("error");
      expect((await createOrganization(person.sessionToken, name, { hosting: "managed" })).body.status).toBe("error");
      expect(convexCloud.deploymentCreates - deployments).toBe(1);
    },
    TIMEOUT,
  );
  /**
   * Registers a repository to an organization. No seed adopts an organization a person created, so its repository is
   * imported as a row; one with no organization yet is seeded.
   */
  const registerRepository = async (organizationName: string, repository: { repositoryId: string; repositoryOwnerId: string; owner: string; name: string }) => {
    const printed = (
      await convex([
        "run",
        "--inline-query",
        `return (await ctx.db.query("organizations").withIndex("by_name", (q) => q.eq("name", "${organizationName}")).unique())?._id ?? "none"`,
      ])
    ).trim();
    if (printed === '"none"') {
      await convex(["run", "seed:organizationWithRepository", JSON.stringify({ organizationName, repository })]);
      return;
    }
    const registered = await convex([
      "run",
      "--inline-query",
      `return (await ctx.db.query("codeRepositories").withIndex("by_creation_time").order("desc").take(256)).map((row) => row.repositoryId)`,
    ]);
    if (registered.includes(`"${repository.repositoryId}"`)) return;
    mkdirSync(resolve(SERVER_DIR, ".test-home"), { recursive: true });
    const rows = resolve(SERVER_DIR, ".test-home", `repository-${repository.repositoryId}.jsonl`);
    writeFileSync(rows, `${JSON.stringify({ organizationId: printedText(printed), ...repository })}\n`);
    await convex(["import", "--table", "codeRepositories", "--append", "--yes", rows]);
    rmSync(rows);
  };
  /** A deploy job of a repository registered to `organizationName`, its ids unique to the run. */
  const deployJobOf = async (organizationName: string, suffix: string) => {
    const repository = {
      repositoryId: `${run}-${suffix}`,
      repositoryOwnerId: `${run}-owner-${suffix}`,
      owner: organizationName,
      name: `${organizationName}-organization`,
    };
    await registerRepository(organizationName, repository);
    return await signedIn({
      repository_id: repository.repositoryId,
      repository_owner_id: repository.repositoryOwnerId,
      repository: `${repository.owner}/${repository.name}`,
      workflow_ref: `${repository.owner}/${repository.name}/.github/workflows/pipeline.yml@refs/heads/main`,
    });
  };
  /** The account that may create organizations, and owns each one it creates, and any other account. */
  let person: { readonly sessionToken: string };
  let other: { readonly sessionToken: string };

  beforeAll(async () => {
    person = { sessionToken: await sessionOfPlatformAdmin() };
    other = await registerAccount(new ConvexHttpClient(convexUrl), await createSoftwarePasskey("jive.sh"));
  }, TIMEOUT);

  const organizationIdOf = async (name: string) =>
    printedText(
      await convex(["run", "--inline-query", `return (await ctx.db.query("organizations").withIndex("by_name", (q) => q.eq("name", "${name}")).first())._id`]),
    );

  test(
    "an account without the admin platform role creates a self-hosted organization it owns, and is refused a managed one until billing exists; nothing is created in Convex",
    async () => {
      const projects = convexCloud.projects.length;
      const managed = await createOrganization(other.sessionToken, `others-managed-${run}`, { hosting: "managed" });
      // First, so what is created is checked whatever the answer was.
      expect(convexCloud.projects.length).toBe(projects);
      expect(managed.body).toMatchObject({
        status: "error",
        errorData: "Managed organizations need billing details, which are coming soon. Create a self-hosted organization meanwhile.",
      });
      const selfHostedName = `others-selfhosted-${run}`;
      const selfHosted = await createOrganization(other.sessionToken, selfHostedName, {
        hosting: "selfHosted",
        url: "https://others.example",
        adminKey: "others-key",
      });
      expect(selfHosted.body).toMatchObject({
        status: "success",
        value: { name: selfHostedName, convexServer: { hosting: "selfHosted", url: "https://others.example" } },
      });
      const list = (sessionToken: string) =>
        new ConvexHttpClient(convexUrl).query(api.organizations.list, { sessionToken }).then((all) => all.map((listed) => listed.name));
      expect(await list(other.sessionToken)).toContain(selfHostedName);
      expect(await list(other.sessionToken)).not.toContain(`others-managed-${run}`);
      expect(await list(person.sessionToken)).not.toContain(selfHostedName);
      expect(convexCloud.projects.length).toBe(projects);
    },
    TIMEOUT,
  );

  test(
    "an owner removes a self-hosted organization with no repository or connection, and frees its name; nobody else can, nor remove a managed one or one with a repository",
    async () => {
      const client = new ConvexHttpClient(convexUrl);
      const remove = (sessionToken: string, name: string) => client.mutation(api.organizations.remove, { sessionToken, name });
      const list = (sessionToken: string) => client.query(api.organizations.list, { sessionToken }).then((all) => all.map((listed) => listed.name));
      const name = `removable-${run}`;
      const selfHosted = { hosting: "selfHosted", url: "https://removable.example", adminKey: "removable-key" };
      expect((await createOrganization(other.sessionToken, name, selfHosted)).body.status).toBe("success");

      expect(await refusal(remove(person.sessionToken, name))).toBe("This organization is unavailable to this account.");
      expect(await refusal(remove("jive_not-a-token", name))).toContain("no live session");
      expect(await list(other.sessionToken)).toContain(name);

      const organizationId = printedText(
        await convex([
          "run",
          "--inline-query",
          `return (await ctx.db.query("organizations").withIndex("by_name", (q) => q.eq("name", "${name}")).unique())._id`,
        ]),
      );
      await remove(other.sessionToken, name);
      expect(await list(other.sessionToken)).not.toContain(name);
      // Nothing Jive kept for it is left.
      const leftOver = printedFields(
        await convex([
          "run",
          "--inline-query",
          `return { organizations: (await ctx.db.get("${organizationId}")) === null ? 0 : 1, memberships: (await ctx.db.query("organizationMemberships").withIndex("by_organization_and_account", (q) => q.eq("organizationId", "${organizationId}")).take(256)).length, implementations: (await ctx.db.query("resourceImplementations").withIndex("by_organization_and_kind", (q) => q.eq("organizationId", "${organizationId}")).take(256)).length, repositories: (await ctx.db.query("codeRepositories").withIndex("by_organization", (q) => q.eq("organizationId", "${organizationId}")).take(256)).length }`,
        ]),
      );
      expect(leftOver).toEqual({ organizations: 0, memberships: 0, implementations: 0, repositories: 0 });
      const credential = await convex([
        "run",
        "--component",
        "accountKeys",
        "--inline-query",
        `return (await ctx.db.query("convexServerCredentials").withIndex("by_creation_time").take(256)).filter((row) => row.organizationId === "${organizationId}").length`,
      ]);
      expect(credential.trim()).toBe("0");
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
      await registerRepository(withRepository, {
        repositoryId: `${run}-removable`,
        repositoryOwnerId: `${run}-removable-owner`,
        owner: withRepository,
        name: "kept",
      });
      expect(await refusal(remove(other.sessionToken, withRepository))).toBe("Remove the organization's repositories and connections first.");
      expect(await list(other.sessionToken)).toContain(withRepository);
    },
    TIMEOUT,
  );

  test(
    "a registration never adopts an organization a person created, by either seed",
    async () => {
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
      const rows = await convex([
        "run",
        "--inline-query",
        `return [...await ctx.db.query("codeRepositories").withIndex("by_creation_time").take(256), ...await ctx.db.query("organizations").withIndex("by_creation_time").take(256)]`,
      ]);
      expect(rows).not.toContain(`${run}-adopt"`);
      expect(rows).not.toContain(`${run}-gh`);
    },
    TIMEOUT,
  );

  test(
    "an unmarked organization made while create was open is not adopted either",
    async () => {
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
    },
    TIMEOUT,
  );

  test(
    "a self-hosted organization records the address it was given, and its deploy job gets that address and the admin key",
    async () => {
      const name = `selfhosted-${run}`;
      const repo = defaultRepositoryFor(name);
      const created = await createOrganization(
        person.sessionToken,
        name,
        {
          hosting: "selfHosted",
          url: "https://convex.acme.example",
          adminKey: "acme-admin-key",
        },
        repo,
      );
      const createdValue = fieldsOf(created.body.value);
      const createdUuid = Schema.decodeUnknownSync(Schema.String)(createdValue["uuid"]);
      expect(createdUuid).toMatch(UUID_PATTERN);
      expect(created.body.value).toEqual({
        name,
        uuid: createdUuid,
        domain: orgDomainOf(createdUuid),
        convexServer: { hosting: "selfHosted", url: "https://convex.acme.example" },
        repository: { owner: repo.owner, name: repo.name },
        awaitingFirstDeploy: true,
      });
      const listed = await new ConvexHttpClient(convexUrl).query(api.organizations.list, { sessionToken: person.sessionToken });
      expect(Option.getOrThrow(Arr.findFirst(listed, (organization) => organization.name === name))).toEqual({
        name,
        uuid: createdUuid,
        domain: orgDomainOf(createdUuid),
        codeRepositories: [{ owner: repo.owner, name: repo.name }],
        convexServer: { hosting: "selfHosted", url: "https://convex.acme.example" },
        awaitingFirstDeploy: true,
        deployingRepository: { owner: repo.owner, name: repo.name },
      });
      expect(JSON.stringify(listed)).not.toContain("acme-admin-key");
      const anyone = new ConvexHttpClient(convexUrl);
      expect(await maybe(anyone.query(api.organizations.convexServerUrl, { name }))).toEqual(Option.none());
      expect(await maybe(anyone.query(api.organizations.convexServerUrl, { name, sessionToken: other.sessionToken }))).toEqual(Option.none());
      expect(await present(anyone.query(api.organizations.convexServerUrl, { name, sessionToken: person.sessionToken }))).toBe("https://convex.acme.example");
      expect(await maybe(anyone.query(api.organizations.convexServerUrl, { name: `missing-${run}` }))).toEqual(Option.none());

      const job = await signedIn({
        repository_id: repo.immutableId,
        repository_owner_id: repo.ownerImmutableId,
        repository: `${repo.owner}/${repo.name}`,
        workflow_ref: `${repo.owner}/${repo.name}/.github/workflows/pipeline.yml@refs/heads/main`,
      });
      const { body } = await provisionServer(job, name);
      expect(body.value).toEqual({
        status: "ready",
        instanceId: expect.any(String),
        instance: { name },
        outputs: { hosting: "selfHosted", url: "https://convex.acme.example", adminKey: "acme-admin-key" },
      });
      expect(JSON.stringify(body.logLines)).not.toContain("acme-admin-key");
      const stored = await convex([
        "run",
        "--component",
        "accountKeys",
        "--inline-query",
        `return await ctx.db.query("convexServerCredentials").withIndex("by_creation_time").take(256)`,
      ]);
      expect(stored).not.toContain("acme-admin-key");
    },
    TIMEOUT,
  );

  /** The repository the organization's server is bound to, by GitHub's id, or "unbound". */
  const boundTo = async (name: string) => {
    return printedText(
      await convex([
        "run",
        "--inline-query",
        `const row = await ctx.db.query("organizations").withIndex("by_name", (q) => q.eq("name", "${name}")).first(); const id = row?.convexServer?.codeRepositoryId; return id === undefined ? "unbound" : (await ctx.db.get(id)).repositoryId`,
      ]),
    );
  };
  const storedKeyOf = async (organizationId: string) =>
    printedRows(
      await convex([
        "run",
        "--component",
        "accountKeys",
        "--inline-query",
        `return await ctx.db.query("convexServerCredentials").withIndex("by_creation_time").take(256)`,
      ]),
    ).filter((stored) => stored["organizationId"] === organizationId);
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
      repository_id: repository.repositoryId,
      repository_owner_id: repository.repositoryOwnerId,
      repository: `${repository.owner}/${repository.name}`,
      workflow_ref: `${repository.owner}/${repository.name}/.github/workflows/pipeline.yml@refs/heads/main`,
      ...claims,
    });
  };

  test(
    "a managed organization gets a project and production deployment in Jive's own team, and each deploy a key of its own that expires in an hour; none is stored",
    async () => {
      const name = `managed-${run}`;
      const repo = defaultRepositoryFor(name);
      const created = await createOrganization(person.sessionToken, name, { hosting: "managed" }, repo);
      expect(created.body).toMatchObject({ status: "success" });
      const deployment = lastOf(convexCloud.deployments);
      expect(lastOf(convexCloud.projects)).toEqual({ id: deployment.projectId, slug: name, team: CONVEX_TEAM });
      // Its project's default production: with none, Convex's dashboard creates a second one when someone opens that page.
      expect(deployment).toMatchObject({ deploymentType: "prod", kind: "cloud", reference: "production", region: "aws-us-east-1", isDefault: true });
      const createdValue = fieldsOf(created.body.value);
      const createdUuid = Schema.decodeUnknownSync(Schema.String)(createdValue["uuid"]);
      expect(createdUuid).toMatch(UUID_PATTERN);
      expect(created.body.value).toEqual({
        name,
        uuid: createdUuid,
        domain: orgDomainOf(createdUuid),
        convexServer: { hosting: "managed", url: deployment.deploymentUrl },
        repository: { owner: repo.owner, name: repo.name },
        awaitingFirstDeploy: true,
      });
      const minted = () => convexCloud.deployKeys.filter((key) => key.deployment === deployment.name);
      expect(minted()).toEqual([]);

      const job = await signedIn({
        repository_id: repo.immutableId,
        repository_owner_id: repo.ownerImmutableId,
        repository: `${repo.owner}/${repo.name}`,
        workflow_ref: `${repo.owner}/${repo.name}/.github/workflows/pipeline.yml@refs/heads/main`,
      });
      for (let deploy = 1; deploy <= 2; deploy += 1) {
        const before = Date.now();
        const { body } = await provisionServer(job, name);
        const key = lastOf(minted());
        expect(body.value).toEqual({
          status: "ready",
          instanceId: expect.any(String),
          instance: { name },
          outputs: { hosting: "managed", url: deployment.deploymentUrl, deployKey: key.value },
        });
        expect(JSON.stringify(body.logLines)).not.toContain(key.value);
        expect(minted()).toHaveLength(deploy);
        expect(key.expiresAt).toBeGreaterThanOrEqual(before + 60 * 60 * 1000);
        expect(key.expiresAt).toBeLessThanOrEqual(Date.now() + 60 * 60 * 1000);
        expect(key.allowedActions).toContain("deployment:deploy");
      }
      expect(await storedKeyOf(await organizationIdOf(name))).toEqual([]);
      expect(JSON.stringify(created)).not.toContain(CONVEX_TEAM_TOKEN);
    },
    TIMEOUT,
  );

  test(
    "a job that isn't the shared pipeline's deploy job on main gets no key and binds nothing",
    async () => {
      for (const { label, claims, reason } of [
        { label: "own", claims: { job_workflow_ref: "x/y/.github/workflows/pipeline.yml@refs/heads/main" }, reason: "only a job of Jive's shared pipeline" },
        {
          label: "branch",
          claims: { job_workflow_ref: "jive-sh/jive/.github/workflows/reusable-pipeline.yml@refs/heads/try" },
          reason: "only a job of Jive's shared pipeline",
        },
        { label: "tag", claims: { ref: "refs/tags/v1" }, reason: "only a job on the default branch" },
        // Off main, and off the shared pipeline, an unprotected ref changes nothing.
        {
          label: "own-unprotected",
          claims: { job_workflow_ref: "x/y/.github/workflows/pipeline.yml@refs/heads/main", ref_protected: "false" },
          reason: "only a job of Jive's shared pipeline",
        },
        {
          label: "pipeline-branch-unprotected",
          claims: { job_workflow_ref: "jive-sh/jive/.github/workflows/reusable-pipeline.yml@refs/heads/try", ref_protected: "false" },
          reason: "only a job of Jive's shared pipeline",
        },
        { label: "branch-unprotected", claims: { ref: "refs/heads/try", ref_protected: "false" }, reason: "only a job on the default branch" },
        { label: "tag-unprotected", claims: { ref: "refs/tags/v1", ref_protected: "false" }, reason: "only a job on the default branch" },
      ]) {
        const name = `job-${label}-${run}`;
        const repo = defaultRepositoryFor(name);
        expect((await createOrganization(person.sessionToken, name, { hosting: "managed" }, repo)).body.status).toBe("success");
        const job = await signedIn({
          repository_id: repo.immutableId,
          repository_owner_id: repo.ownerImmutableId,
          repository: `${repo.owner}/${repo.name}`,
          workflow_ref: `${repo.owner}/${repo.name}/.github/workflows/pipeline.yml@refs/heads/main`,
          ...claims,
        });
        const deployKeys = convexCloud.deployKeys.length;
        expect((await provisionServer(job, name)).body.value).toMatchObject({ status: "refused", reason: expect.stringContaining(reason) });
        expect(await boundTo(name)).toBe(repo.immutableId);
        expect(convexCloud.deployKeys.length).toBe(deployKeys);
      }
    },
    TIMEOUT,
  );

  test(
    "a deploy job on an unprotected main gets its organization a key and keeps its bound repository",
    async () => {
      const name = `unprotected-main-${run}`;
      const repo = defaultRepositoryFor(name);
      expect((await createOrganization(person.sessionToken, name, { hosting: "managed" }, repo)).body.status).toBe("success");
      const job = await signedIn({
        repository_id: repo.immutableId,
        repository_owner_id: repo.ownerImmutableId,
        repository: `${repo.owner}/${repo.name}`,
        workflow_ref: `${repo.owner}/${repo.name}/.github/workflows/pipeline.yml@refs/heads/main`,
        ref_protected: "false",
      });
      expect((await provisionServer(job, name)).body.value).toMatchObject({ status: "ready", outputs: { hosting: "managed" } });
      expect(await boundTo(name)).toBe(repo.immutableId);
      // The binding holds there too: another repository of the organization, as unprotected, gets no key.
      const sibling = await jobOfRepository(name, `${run}-unprotected-sibling`, { ref_protected: "false" });
      const deployKeys = convexCloud.deployKeys.length;
      expect((await provisionServer(sibling, name)).body.value).toMatchObject({ status: "refused", reason: expect.stringContaining("which it is bound to") });
      expect(convexCloud.deployKeys.length).toBe(deployKeys);
    },
    TIMEOUT,
  );

  test(
    "the repository bound at creation deploys the server, and any other of the same organization is refused, with no key and the binding kept",
    async () => {
      for (const name of [`managed-${run}`, `selfhosted-${run}`]) {
        const first = defaultRepositoryFor(name).immutableId;
        expect(await boundTo(name)).toBe(first);
        const deployKeys = convexCloud.deployKeys.length;
        const { body } = await provisionServer(await jobOfRepository(name, `${run}-sibling-${name}`), name);
        expect(body.value).toEqual({
          status: "refused",
          reason: `the Convex server of ${name} is deployed by ${name}/${name}-organization, which it is bound to`,
        });
        expect(await boundTo(name)).toBe(first);
        expect(convexCloud.deployKeys.length).toBe(deployKeys);
      }
    },
    TIMEOUT,
  );

  test(
    "a registered organization's server is deployed only by the repository its registration names, unbound or bound to another",
    async () => {
      await convex(["run", "deploys:afterDeploy", JSON.stringify({ sourceCommitSha: "a1b2c3d", environment: "latest" })]);
      const intruder = `${run}-intruder`;
      const job = await jobOfRepository("open-empires", intruder);
      const refusal = { status: "refused", reason: "the Convex server of open-empires is deployed by the repository its registration names" };
      const deployKeys = convexCloud.deployKeys.length;
      expect((await provisionServer(job, "open-empires")).body.value).toEqual(refusal);
      expect(await boundTo("open-empires")).toBe("1475377365");

      // Bound to another, as a repository that got there before the registration was compared would have left it.
      const id = await organizationIdOf("open-empires");
      const convexServer = fieldsOf(printedFields(await convex(["run", "--inline-query", `return await ctx.db.get("${id}")`]))["convexServer"]);
      const intruderId = printedText(
        await convex([
          "run",
          "--inline-query",
          `return (await ctx.db.query("codeRepositories").withIndex("by_creation_time").order("desc").take(256)).find((r) => r.repositoryId === "${intruder}")._id`,
        ]),
      );
      await convex([
        "run",
        "organizations:recordConvexServer",
        JSON.stringify({ organizationId: id, convexServer: { ...convexServer, codeRepositoryId: intruderId } }),
      ]);
      expect((await provisionServer(job, "open-empires")).body.value).toEqual(refusal);
      const deploy = await run_(["bunx", "convex", "run", "deploys:afterDeploy", JSON.stringify({ sourceCommitSha: "a1b2c3d", environment: "latest" })]);
      expect(deploy.exitCode).not.toBe(0);
      expect(deploy.stderr).toContain("is bound to a repository other than the one its registration names");
      await convex(["run", "organizations:recordConvexServer", JSON.stringify({ organizationId: id, convexServer })]);
      expect(convexCloud.deployKeys.length).toBe(deployKeys);
    },
    TIMEOUT,
  );

  test(
    "no key is minted for a row nobody can account for, another team's, a moved deployment, or this server's own project and deployment; nothing is bound",
    async () => {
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
      convexCloud.deployments.push({
        projectId: aliasId,
        name: "d-jive-server",
        deploymentType: "prod",
        deploymentUrl: "https://jive-server.convex.cloud",
        kind: "cloud",
      });
      await importRows("organizations", [
        { name: names.unaccounted, convexServer: server(names.unaccounted) },
        { name: names.foreign, seeded: true, convexServer: server(names.foreign, CONVEX_TEAM + 1) },
        { name: names.moved, seeded: true, convexServer: server(names.moved) },
        { name: names.alias, seeded: true, convexServer: server("jive-server") },
      ]);
      // The local deployment keeps rows between runs, and two of one name can't be told apart.
      if (
        (
          await convex([
            "run",
            "--inline-query",
            `return (await ctx.db.query("organizations").withIndex("by_name", (q) => q.eq("name", "jive-server")).take(256)).length`,
          ])
        ).trim() === "0"
      ) {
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
        await convex([
          "run",
          "seed:resourceImplementation",
          JSON.stringify({ organizationName: name, kind: KIND_CONVEX, implementation: "jive-connector-backend-host-convex" }),
        ]);
        const job = await jobOfRepository(name, `${run}-job-${name}`);
        expect({ name, value: (await provisionServer(job, name)).body.value }).toEqual({
          name,
          value: { status: "refused", reason: expect.stringContaining(reason) },
        });
        expect({ name, bound: await boundTo(name) }).toEqual({ name, bound: "unbound" });
      }
      expect(convexCloud.deployKeys.length).toBe(deployKeys);
      // Removed, so no later test finds them: this server's project is no organization's.
      expect((await createOrganization(person.sessionToken, "jive-server", { hosting: "managed" })).body.status).toBe("error");
    },
    TIMEOUT,
  );

  test(
    "a reply of Convex's that is not JSON is never repeated in an error",
    async () => {
      const name = `not-json-${run}`;
      convexCloud.maybeNotJson = Option.some("<html>internal detail</html>");
      const { body } = await createOrganization(person.sessionToken, name, { hosting: "managed" });
      convexCloud.maybeNotJson = Option.none();
      expect(body.status).toBe("error");
      // The local backend answers an error's whole text, log lines included, so a reply repeated anywhere would be here.
      expect(JSON.stringify(body)).toContain("is not JSON");
      expect(JSON.stringify(body)).not.toContain("internal");
      expect(JSON.stringify(body)).not.toContain("<html>");
    },
    TIMEOUT,
  );

  test(
    "no key is minted when this server's own project, or its deployment, can't be found",
    async () => {
      const name = `managed-${run}`;
      const repo = defaultRepositoryFor(name);
      const job = await signedIn({
        repository_id: repo.immutableId,
        repository_owner_id: repo.ownerImmutableId,
        repository: `${repo.owner}/${repo.name}`,
        workflow_ref: `${repo.owner}/${repo.name}/.github/workflows/pipeline.yml@refs/heads/main`,
      });
      const refusal = { status: "refused", reason: expect.stringContaining("this server's own deployment could not be found") };
      for (const part of ["projects", "deployments"] as const) {
        const { projects, deployments } = convexCloud;
        const deployKeys = convexCloud.deployKeys.length;
        if (part === "projects") convexCloud.projects = convexCloud.projects.filter(({ slug }) => slug !== "jive-server");
        else convexCloud.deployments = convexCloud.deployments.filter(({ projectId }) => projectId !== 1);
        const { body } = await provisionServer(job, name);
        Object.assign(convexCloud, { projects, deployments });
        expect({ part, value: body.value }).toEqual({ part, value: refusal });
        expect(convexCloud.deployKeys.length).toBe(deployKeys);
      }
    },
    TIMEOUT,
  );

  test(
    "each managed organization's usage this month is read from its deployment with Jive's team token; a self-hosted one is not listed",
    async () => {
      const usage = await new ConvexHttpClient(convexUrl).action(api.organizations.usage, { sessionToken: person.sessionToken });
      expect(Option.getOrThrow(Arr.findFirst(usage, (organization) => organization.name === `managed-${run}`))).toEqual({
        name: `managed-${run}`,
        usage: {
          status: "measured",
          seedStatus: "complete",
          metrics: [
            { metric: "aiGatewaySpend", unit: "dollars", currentMonth: 1.25 },
            { metric: "databaseStorage", unit: "GB", currentMonth: 0.02 },
            { metric: "functionCalls", unit: "calls", currentMonth: 340 },
          ],
        },
      });
      expect(Arr.findFirst(usage, (organization) => organization.name === `selfhosted-${run}`)).toEqual(Option.none());
      expect(JSON.stringify(usage)).not.toContain(CONVEX_TEAM_TOKEN);
      await expect(new ConvexHttpClient(convexUrl).action(api.organizations.usage, { sessionToken: "jive_session_unknown" })).rejects.toThrow(
        "The session token opens no live session",
      );
    },
    TIMEOUT,
  );

  test(
    "the organization's tabs: connectors, workflows and billing, read inside Convex's runtime",
    async () => {
      const name = `managed-${run}`;
      const client = new ConvexHttpClient(convexUrl);
      const named = { sessionToken: person.sessionToken, name };
      const organizationId = printedText(
        await convex([
          "run",
          "--inline-query",
          `return (await ctx.db.query("organizations").withIndex("by_name", (q) => q.eq("name", "${name}")).first())._id`,
        ]),
      );
      const packageName = `@chaine.dance/tabs-${run}`;
      await importRows("resourceImplementations", [{ organizationId, kind: KIND, implementation: "jive-connector-package-registry-npm" }]);
      await convex(["run", "--component", "accountKeys", "npmConnection:save", JSON.stringify({ organizationId, token: NPM_TOKEN })]);
      expect(await connectNpmSession(organizationId)).toMatchObject({ status: "connected" });
      npm.packages.set(packageName, { maintainers: ["jive-test-account"], publishedBy: ["trust-tabs"] });
      npm.trust = [
        {
          id: "trust-tabs",
          type: "github",
          claims: { repository: `${name}/${name}-organization`, workflow_ref: { file: "pipeline.yml" }, environment: "latest" },
        },
      ];
      expect((await provision(await deployJobOf(name, "tabs"), { instance: { packageName } })).body.value).toMatchObject({ status: "ready" });
      const connectors = await client.query(api.organizations.connectors, named);
      expect(firstOf(connectors)).toMatchObject({ kind: "github", state: "notConnected" });
      expect(nthOf(connectors, 1)).toMatchObject({
        kind: "npm",
        state: "connected",
        resources: { packages: [{ name: packageName, codeRepository: { owner: name, name: `${name}-organization` } }] },
      });
      expect(nthOf(connectors, 2)).toMatchObject({ kind: "convex", state: "connected", resources: { server: { hosting: "managed" } } });
      expect(await client.action(api.organizations.billing, named)).toMatchObject({
        hosting: "managed",
        usage: {
          status: "measured",
          complete: true,
          lines: [{ label: "Function calls", unit: "calls", value: 340, projectedCost: 0 }, {}, {}, {}, {}, {}, {}, {}, {}, {}],
        },
      });
      await expect(client.query(api.organizations.connectors, { ...named, sessionToken: other.sessionToken })).rejects.toThrow(
        "This organization is unavailable to this account.",
      );
    },
    TIMEOUT,
  );

  test(
    "organization billing snapshot subscriptions deliver provider changes and hide demoted owner billing",
    async () => {
      const name = `live-reads-${run}`;
      const owner = { name, sessionToken: person.sessionToken };
      expect((await createOrganization(person.sessionToken, name, { hosting: "managed" })).body.status).toBe("success");
      const organizationId = printedText(
        await convex([
          "run",
          "--inline-query",
          `return (await ctx.db.query("organizations").withIndex("by_name", (q) => q.eq("name", "${name}")).unique())._id`,
        ]),
      );
      const client = new ConvexClient(convexUrl);
      const billing: Array<number | string> = [];
      client.onUpdate(api.organizations.billingSnapshot, owner, (snapshot) => {
        for (const billed of Option.toArray(Option.fromNullOr(snapshot))) {
          if (billed.hosting !== "managed") continue;
          if (billed.usage.status === "measured") billing.push(...Option.toArray(Option.fromNullishOr(firstOf(billed.usage.lines).value)));
          else billing.push(billed.usage.status);
        }
      });
      const refresh = () => convex(["run", "organizationSnapshots:refresh", JSON.stringify({ readsStorage: false })]);
      const until = async (condition: () => boolean) => {
        const deadline = Date.now() + 8_000;
        while (!condition() && Date.now() < deadline) await Bun.sleep(20);
        expect(condition()).toBe(true);
      };
      try {
        // Creating it read its first figures, without waiting for the hourly refresh.
        await until(() => billing.includes(340));
        snapshotUsage = 411;
        await refresh();
        await until(() => billing.includes(411));
        const accountId = printedText(await convex(["run", "--inline-query", `return (await ctx.db.get("${organizationId}")).createdByAccountId`]));
        await convex(["run", "organizationMemberships:set", JSON.stringify({ organizationId, accountId, role: "member" })]);
        await until(() => Option.contains(Arr.last(billing), "ownersOnly"));
      } finally {
        snapshotUsage = 340;
        await client.close();
      }
    },
    TIMEOUT,
  );

  test(
    "an account that owns no organization reads no organization's usage, and no deployment is asked",
    async () => {
      // A new account: `other` owns the self-hosted organization it created above.
      const ownsNone = await registerAccount(new ConvexHttpClient(convexUrl), await createSoftwarePasskey("jive.sh"));
      // After registering, which takes long enough for the billing refresh to ask deployments in the background.
      usageRequests.length = 0;
      await expect(new ConvexHttpClient(convexUrl).action(api.organizations.usage, { sessionToken: ownsNone.sessionToken })).rejects.toThrow(
        "This account doesn't own this organization.",
      );
      expect(usageRequests).toEqual([]);
    },
    TIMEOUT,
  );

  test(
    "Jive's team token is never sent to a deployment recorded in another team, and a deployment's failure is reported without its text",
    async () => {
      const address = (name: string) => `${managementApi.url.origin}/deployment/${name}`;
      const ownerId = JSON.parse(
        await convex([
          "run",
          "--inline-query",
          `return (await ctx.db.query("accounts").withIndex("by_username", (q) => q.eq("username", "${PLATFORM_ADMIN_FIXTURE}")).first())._id`,
        ]),
      );
      mkdirSync(resolve(SERVER_DIR, ".test-home"), { recursive: true });
      const rows = resolve(SERVER_DIR, ".test-home", `usage-${run}.jsonl`);
      writeFileSync(
        rows,
        [
          {
            name: `foreign-${run}`,
            seeded: true,
            ownerAccountId: ownerId,
            convexServer: { hosting: "managed", url: address(`foreign-${run}`), team: CONVEX_TEAM + 1 },
          },
          {
            name: `broken-${run}`,
            seeded: true,
            ownerAccountId: ownerId,
            convexServer: { hosting: "managed", url: address(`broken-${run}`), team: CONVEX_TEAM },
          },
        ]
          .map((row) => `${JSON.stringify(row)}\n`)
          .join(""),
      );
      await convex(["import", "--table", "organizations", "--append", "--yes", rows]);
      await convex(["run", "organizations:initializeMemberships", "{}"]);
      rmSync(rows);
      usageRequests.length = 0;
      const usage = await new ConvexHttpClient(convexUrl).action(api.organizations.usage, { sessionToken: person.sessionToken });
      expect(usage.some(({ name }) => name === `foreign-${run}`)).toBe(false);
      expect(usageRequests).not.toContain(`foreign-${run}`);
      expect(usageRequests).toContain(`broken-${run}`);
      expect(Option.getOrThrow(Arr.findFirst(usage, ({ name }) => name === `broken-${run}`)).usage).toEqual({
        status: "unavailable",
        reason: "Its Convex deployment did not report its usage.",
      });
      expect(JSON.stringify(usage)).not.toContain("internal detail");
    },
    TIMEOUT,
  );

  test(
    "a project already in Jive's team is refused, never adopted: no deployment, no deploy key, no organization",
    async () => {
      const taken = `taken-${run}`;
      convexCloud.projects.push({ id: convexCloud.projects.length + 1, slug: taken, team: CONVEX_TEAM });
      const deployments = convexCloud.deployments.length;
      const deployKeys = convexCloud.deployKeys.length;
      const { body } = await createOrganization(person.sessionToken, taken, { hosting: "managed" });
      expect(body.status).toBe("error");
      expect(JSON.stringify(body.errorData)).toContain("already has a project");
      expect(convexCloud.deployments.length).toBe(deployments);
      expect(convexCloud.deployKeys.length).toBe(deployKeys);
      expect(await maybe(new ConvexHttpClient(convexUrl).query(api.organizations.convexServerUrl, { name: taken }))).toEqual(Option.none());
    },
    TIMEOUT,
  );

  test(
    "a taken name, a malformed name or address, or a dead session is refused, creating nothing in Convex",
    async () => {
      const name = `selfhosted-${run}`;
      const projects = convexCloud.projects.length;
      for (const { sessionToken, organizationName, convexServer, message } of [
        {
          sessionToken: person.sessionToken,
          organizationName: name,
          convexServer: { hosting: "managed" },
          message: `An organization named ${name} already exists.`,
        },
        {
          sessionToken: person.sessionToken,
          organizationName: "Has Spaces",
          convexServer: { hosting: "managed" },
          message: "An organization name is 3 to 64 lowercase letters",
        },
        {
          sessionToken: person.sessionToken,
          organizationName: `other-${run}`,
          convexServer: { hosting: "selfHosted", url: "convex.acme.example", adminKey: "k" },
          message: "an http or https URL",
        },
        {
          sessionToken: "jive_session_unknown",
          organizationName: `other-${run}`,
          convexServer: { hosting: "managed" },
          message: "The session token opens no live session",
        },
      ]) {
        const { body } = await createOrganization(sessionToken, organizationName, convexServer);
        expect(body.status).toBe("error");
        expect(JSON.stringify(body.errorData)).toContain(message);
      }
      expect(convexCloud.projects.length).toBe(projects);
    },
    TIMEOUT,
  );

  test(
    "a deploy job naming another organization, or of an organization with no server, is refused",
    async () => {
      const sessionToken = await signedIn({
        repository_id: defaultRepositoryFor(`selfhosted-${run}`).immutableId,
        repository_owner_id: defaultRepositoryFor(`selfhosted-${run}`).ownerImmutableId,
        repository: `${defaultRepositoryFor(`selfhosted-${run}`).owner}/${defaultRepositoryFor(`selfhosted-${run}`).name}`,
        workflow_ref: `${defaultRepositoryFor(`selfhosted-${run}`).owner}/${defaultRepositoryFor(`selfhosted-${run}`).name}/.github/workflows/pipeline.yml@refs/heads/main`,
      });
      expect((await provisionServer(sessionToken, "jive-sh")).body.value).toMatchObject({
        status: "refused",
        reason: expect.stringContaining(`naming the repository's organization, selfhosted-${run}`),
      });
      const bare = `bare-${run}`;
      const bareJob = await deployJobOf(bare, "b");
      await convex([
        "run",
        "seed:resourceImplementation",
        JSON.stringify({ organizationName: bare, kind: KIND_CONVEX, implementation: "jive-connector-backend-host-convex" }),
      ]);
      expect((await provisionServer(bareJob, bare)).body.value).toEqual({ status: "refused", reason: `the organization ${bare} has no Convex server yet` });
    },
    TIMEOUT,
  );

  test(
    "the deploy's after-deploy step preserves existing registered targets and allocates nothing, twice without change",
    async () => {
      const args = JSON.stringify({ sourceCommitSha: "a1b2c3d", environment: "latest" });
      const projectCreates = convexCloud.projectCreates;
      const deploymentCreates = convexCloud.deploymentCreates;
      const first = printedFields(await convex(["run", "deploys:afterDeploy", args]));
      const second = printedFields(await convex(["run", "deploys:afterDeploy", args]));
      expect(first).toMatchObject({ repositories: 1, convexServers: 0, npmConnections: 1, memberships: { registeredWithOwner: 2 } });
      expect(convexCloud.projectCreates).toBe(projectCreates);
      expect(convexCloud.deploymentCreates).toBe(deploymentCreates);
      expect(second).toEqual({
        ...first,
        convexServers: 0,
        ownersRecorded: 0,
        devices: { sessions: 0, machines: 0, approvalDevices: 0 },
      });
      const listed = await new ConvexHttpClient(convexUrl).query(api.organizations.list, { sessionToken: person.sessionToken });
      for (const organizationName of ["jive-sh", "open-empires"]) {
        expect(
          Option.getOrThrow(
            Option.fromNullishOr(Option.getOrThrow(Arr.findFirst(listed, (organization) => organization.name === organizationName)).convexServer),
          ),
        ).toEqual({
          hosting: "managed",
          url: `${managementApi.url.origin}/deployment/existing-${organizationName}`,
        });
      }
      const registered = await convex([
        "run",
        "--inline-query",
        `return (await ctx.db.query("codeRepositories").withIndex("by_creation_time").order("desc").take(256)).filter((row) => row.name === "open-empires-organization")`,
      ]);
      expect(registered.split("1475377365")).toHaveLength(2);
      const jiveShRows = await convex([
        "run",
        "--inline-query",
        `return await ctx.db.query("organizations").withIndex("by_name", (q) => q.eq("name", "jive-sh")).take(256)`,
      ]);
      expect(jiveShRows.split("214628231")).toHaveLength(2);
    },
    TIMEOUT,
  );

  describe("a person provisioning for a pipeline they name", () => {
    interface Repository {
      readonly owner: string;
      readonly name: string;
    }
    /** `provision` with a pipeline named, as `jive provision --repository` calls it. */
    const provisionFor = (
      sessionToken: string,
      input: { readonly kind: string; readonly instance: unknown; readonly pipeline: Readonly<Record<string, unknown>> & { readonly repository: Repository } },
    ) => callAction("provision", { sessionToken, ...input });
    const provisionServerFor = (sessionToken: string, name: string, repository: Repository) =>
      provisionFor(sessionToken, { kind: KIND_CONVEX, instance: { name }, pipeline: { repository } });
    const notOwned = ({ owner, name }: Repository) => ({
      status: "refused",
      reason: `${owner}/${name} is not a code repository registered to an organization this account owns`,
    });
    const NO_SESSION = {
      status: "refused",
      reason: "the session token opens no live session; sign in with `jive login`, or a deploy job with `jive login --cicd`",
    };
    const keyCount = () => convexCloud.deployKeys.length;
    const accountIdOf = async (sessionToken: string) => {
      const { username } = await present(new ConvexHttpClient(convexUrl).query(api.accounts.me, { sessionToken }));
      return printedText(
        await convex([
          "run",
          "--inline-query",
          `return (await ctx.db.query("accounts").withIndex("by_username", (q) => q.eq("username", "${username}")).first())._id`,
        ]),
      );
    };
    const rowOf = async (name: string) =>
      printedFields(
        await convex(["run", "--inline-query", `return await ctx.db.query("organizations").withIndex("by_name", (q) => q.eq("name", "${name}")).first()`]),
      );
    /** A repository registered to the organization as a row, and what a person names it by. */
    const registered = async (organizationName: string, suffix: string): Promise<Repository> => {
      const repository = { repositoryId: `${run}-p-${suffix}`, repositoryOwnerId: `${run}-po-${suffix}`, owner: organizationName, name: `app-${suffix}` };
      await registerRepository(organizationName, repository);
      return { owner: repository.owner, name: repository.name };
    };
    /** A managed organization the owner created, bound to its repository. */
    const ownedOrganization = async (suffix: string) => {
      const name = `person-${suffix}-${run}`;
      const boundRepo = {
        owner: name,
        name: `app-${suffix}`,
        immutableId: numericHashOf(`person-repo:${run}:${suffix}`),
        ownerImmutableId: numericHashOf(`person-owner:${run}:${suffix}`),
      };
      expect((await createOrganization(person.sessionToken, name, { hosting: "managed" }, boundRepo)).body.status).toBe("success");
      return { name, repository: { owner: boundRepo.owner, name: boundRepo.name }, boundRepo };
    };
    let ownerId: string;
    let otherId: string;

    beforeAll(async () => {
      ownerId = await accountIdOf(person.sessionToken);
      otherId = await accountIdOf(other.sessionToken);
      await convex(["run", "deploys:afterDeploy", JSON.stringify({ sourceCommitSha: "a1b2c3d", environment: "latest" })]);
    }, TIMEOUT);

    test(
      "the owner gets the server's address and a key of its own that expires in an hour, not logged or stored, and the server is bound to the repository they named",
      async () => {
        const { name, repository, boundRepo } = await ownedOrganization("owner");
        const before = Date.now();
        const { body } = await provisionServerFor(person.sessionToken, name, repository);
        const key = lastOf(convexCloud.deployKeys);
        expect(body.value).toEqual({
          status: "ready",
          instanceId: expect.any(String),
          instance: { name },
          outputs: { hosting: "managed", url: expect.any(String), deployKey: key.value },
        });
        expect(key.name).toStartWith(`jive-${repository.owner}-${repository.name}-person-`);
        expect(key.expiresAt).toBeGreaterThanOrEqual(before + 60 * 60 * 1000);
        expect(key.expiresAt).toBeLessThanOrEqual(Date.now() + 60 * 60 * 1000);
        expect(JSON.stringify(body.logLines)).not.toContain(key.value);
        expect(await storedKeyOf(await organizationIdOf(name))).toEqual([]);
        expect(await boundTo(name)).toBe(boundRepo.immutableId);
      },
      TIMEOUT,
    );

    test(
      "a use of the session by provisioning extends it",
      async () => {
        const { name, repository } = await ownedOrganization("extends");
        const sessionToken = `jive_soon-${crypto.randomUUID()}`;
        await importRows("sessions", [
          { accountId: ownerId, tokenHash: await sha256Hex(sessionToken), origin: "browser", createdAt: Date.now(), expiresAt: Date.now() + 2 * 60 * 1000 },
        ]);
        expect((await provisionServerFor(sessionToken, name, repository)).body.value).toMatchObject({ status: "ready" });
        const me = await present(new ConvexHttpClient(convexUrl).query(api.accounts.me, { sessionToken }));
        expect(me.sessionExpiresAt).toBeGreaterThan(Date.now() + 23 * 60 * 60 * 1000);
      },
      TIMEOUT,
    );

    test(
      "another account gets no key and binds nothing, whether it owns no organization or one of its own",
      async () => {
        const { name, repository, boundRepo } = await ownedOrganization("another");
        const keys = keyCount();
        expect((await provisionServerFor(other.sessionToken, name, repository)).body.value).toEqual(notOwned(repository));
        await importRows("organizations", [{ name: `others-own-${run}`, seeded: true, ownerAccountId: otherId }]);
        expect((await provisionServerFor(other.sessionToken, name, repository)).body.value).toEqual(notOwned(repository));
        expect(keyCount()).toBe(keys);
        expect(await boundTo(name)).toBe(boundRepo.immutableId);
      },
      TIMEOUT,
    );

    test(
      "a person naming a repository of an organization another account owns, or one registered to none, is refused the same way",
      async () => {
        // Theirs is whole, so nothing but the owner check stands between it and its admin key.
        const theirName = `others-whole-${run}`;
        await importRows("organizations", [
          { name: theirName, seeded: true, ownerAccountId: otherId, convexServer: { hosting: "selfHosted", url: "https://theirs.example" } },
        ]);
        await convex([
          "run",
          "seed:resourceImplementation",
          JSON.stringify({ organizationName: theirName, kind: KIND_CONVEX, implementation: "jive-connector-backend-host-convex" }),
        ]);
        await convex([
          "run",
          "--component",
          "accountKeys",
          "convexServer:store",
          JSON.stringify({ organizationId: await organizationIdOf(theirName), sealedCredential: "a.b", keyVersion: 1 }),
        ]);
        const theirs = await registered(theirName, "theirs");
        const unregistered = { owner: "chaine-dance", name: `unregistered-${run}` };
        const keys = keyCount();
        for (const repository of [theirs, unregistered]) {
          expect((await provisionServerFor(person.sessionToken, repository.owner, repository)).body.value).toEqual(notOwned(repository));
        }
        expect(keyCount()).toBe(keys);
      },
      TIMEOUT,
    );

    test(
      "an organization with no owner is no one's, even its creator's or the registered owner's",
      async () => {
        const server = { hosting: "selfHosted", url: "https://ownerless.example" };
        await importRows("organizations", [
          { name: `ownerless-seeded-${run}`, seeded: true, convexServer: server },
          { name: `ownerless-created-${run}`, createdByAccountId: ownerId, convexServer: server },
        ]);
        for (const kind of ["seeded", "created"]) {
          const repository = await registered(`ownerless-${kind}-${run}`, `ownerless-${kind}`);
          expect((await provisionServerFor(person.sessionToken, `ownerless-${kind}-${run}`, repository)).body.value).toEqual(notOwned(repository));
        }
      },
      TIMEOUT,
    );

    test(
      "a signed-out session, an expired one and a made-up token are refused",
      async () => {
        const { name, repository, boundRepo } = await ownedOrganization("dead");
        const signedOut = await sessionOfPlatformAdmin();
        await new ConvexHttpClient(convexUrl).mutation(api.sessions.signOut, { sessionToken: signedOut });
        const expired = `jive_expired-${crypto.randomUUID()}`;
        await importRows("sessions", [
          { accountId: ownerId, tokenHash: await sha256Hex(expired), origin: "browser", createdAt: Date.now() - 2000, expiresAt: Date.now() - 1000 },
        ]);
        const keys = keyCount();
        for (const sessionToken of [signedOut, expired, "jive_not-a-token"]) {
          expect((await provisionServerFor(sessionToken, name, repository)).body.value).toEqual(NO_SESSION);
        }
        expect(keyCount()).toBe(keys);
        expect(await boundTo(name)).toBe(boundRepo.immutableId);
      },
      TIMEOUT,
    );

    test(
      "a person's session can't act as a pipeline: it names one, carries no claims, and is handed no connector's credential",
      async () => {
        const { name, repository, boundRepo } = await ownedOrganization("pose");
        const keys = keyCount();
        expect((await provision(person.sessionToken, { kind: KIND_CONVEX, instance: { name } })).body).toMatchObject({
          status: "success",
          value: { status: "refused", reason: expect.stringContaining("a person names the pipeline they provision for") },
        });
        for (const { sessionToken } of [person, other]) {
          expect(await packagesProvision(sessionToken)).toMatchObject({
            body: { value: { status: "refused", reason: expect.stringContaining("a person names the pipeline they provision for") } },
          });
        }
        const job = {
          ref: "refs/heads/main",
          refProtected: true,
          eventName: "push",
          jobWorkflowRef: "jive-sh/jive/.github/workflows/reusable-pipeline.yml@refs/heads/main",
        };
        for (const extra of [{ job }, { organizationId: await organizationIdOf(name) }, { workflowFile: "evil.yml" }]) {
          expect((await provisionFor(person.sessionToken, { kind: KIND_CONVEX, instance: { name }, pipeline: { repository, ...extra } })).body.status).toBe(
            "error",
          );
        }
        const issued = await callAction("connectorCredentials:issue", { sessionToken: person.sessionToken, variables: ["NPM_TOKEN"] });
        expect(issued.body).toMatchObject({
          status: "success",
          value: { issued: {}, refused: [{ variable: "NPM_TOKEN", reason: expect.stringContaining("no live pipeline session") }] },
        });
        expect(keyCount()).toBe(keys);
        expect(await boundTo(name)).toBe(boundRepo.immutableId);
      },
      TIMEOUT,
    );

    test(
      "a deploy job names no pipeline, its own or another's: its claims say which it is",
      async () => {
        const { name, repository, boundRepo } = await ownedOrganization("jobnames");
        const job = await jobOfRepository(name, `${run}-jobnames`);
        const keys = keyCount();
        expect((await provisionServerFor(job, name, repository)).body.value).toEqual({
          status: "refused",
          reason: "a deploy job provisions for its own pipeline and names none",
        });
        expect(keyCount()).toBe(keys);
        expect(await boundTo(name)).toBe(boundRepo.immutableId);
      },
      TIMEOUT,
    );

    test(
      "a person's deploy target is decided as a deploy job's is: the instance, the binding and the registration",
      async () => {
        const { name, repository, boundRepo } = await ownedOrganization("target");
        const second = await registered(name, "target-second");
        expect((await provisionServerFor(person.sessionToken, name, repository)).body.value).toMatchObject({ status: "ready" });
        const keys = keyCount();
        expect((await provisionServerFor(person.sessionToken, name, second)).body.value).toEqual({
          status: "refused",
          reason: `the Convex server of ${name} is deployed by ${name}/app-target, which it is bound to`,
        });
        expect((await provisionServerFor(person.sessionToken, "jive-sh", repository)).body.value).toMatchObject({
          status: "refused",
          reason: expect.stringContaining(`naming the repository's organization, ${name}`),
        });
        const intruder = await registered("open-empires", "open-empires-intruder");
        expect((await provisionServerFor(person.sessionToken, "open-empires", intruder)).body.value).toEqual({
          status: "refused",
          reason: "the Convex server of open-empires is deployed by the repository its registration names",
        });
        expect(keyCount()).toBe(keys);
        expect(await boundTo(name)).toBe(boundRepo.immutableId);
        expect(await boundTo("open-empires")).toBe("1475377365");
      },
      TIMEOUT,
    );

    test(
      "a person is minted no key for a row nobody can account for, another team's server, a moved one, or this server's own, though they own the row",
      async () => {
        const names = { unaccounted: `p-unaccounted-${run}`, foreign: `p-foreign-${run}`, moved: `p-moved-${run}`, alias: `p-alias-${run}` };
        const server = (slug: string, team = CONVEX_TEAM) => ({ hosting: "managed", url: `https://${slug}.convex.cloud`, team });
        for (const { slug, url, deployment } of [
          { slug: names.unaccounted, url: `https://${names.unaccounted}.convex.cloud`, deployment: `d-${names.unaccounted}` },
          { slug: names.foreign, url: `https://${names.foreign}.convex.cloud`, deployment: `d-${names.foreign}` },
          { slug: names.moved, url: "https://elsewhere.convex.cloud", deployment: `d-${names.moved}` },
          { slug: names.alias, url: "https://jive-server.convex.cloud", deployment: "d-jive-server" },
        ]) {
          const id = convexCloud.projects.length + 1;
          convexCloud.projects.push({ id, slug, team: CONVEX_TEAM });
          convexCloud.deployments.push({ projectId: id, name: deployment, deploymentType: "prod", deploymentUrl: url, kind: "cloud" });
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
          await convex([
            "run",
            "seed:resourceImplementation",
            JSON.stringify({ organizationName: name, kind: KIND_CONVEX, implementation: "jive-connector-backend-host-convex" }),
          ]);
          const repository = await registered(name, name);
          expect({ name, value: (await provisionServerFor(person.sessionToken, name, repository)).body.value }).toEqual({
            name,
            value: { status: "refused", reason: expect.stringContaining(reason) },
          });
          expect({ name, bound: await boundTo(name) }).toEqual({ name, bound: "unbound" });
        }
        expect(keyCount()).toBe(keys);
      },
      TIMEOUT,
    );

    test(
      "whether the person still owns the organization is decided again before and inside the binding",
      async () => {
        const { name, boundRepo } = await ownedOrganization("again");
        const codeRepositoryId = printedText(
          await convex([
            "run",
            "--inline-query",
            `return (await ctx.db.query("codeRepositories").withIndex("by_creation_time").order("desc").take(256)).find((r) => r.repositoryId === "${boundRepo.immutableId}")._id`,
          ]),
        );
        const target = { organizationId: await organizationIdOf(name), codeRepositoryId };
        for (const path of ["organizations:deployTarget", "organizations:bindConvexServer"]) {
          expect(printedFields(await convex(["run", path, JSON.stringify({ ...target, askedByAccountId: otherId })]))).toEqual({
            status: "refused",
            reason: "This organization is unavailable to this account.",
          });
        }
        expect(await boundTo(name)).toBe(boundRepo.immutableId);
        expect(printedFields(await convex(["run", "organizations:bindConvexServer", JSON.stringify({ ...target, askedByAccountId: ownerId })]))).toMatchObject({
          status: "allowed",
        });
      },
      TIMEOUT,
    );

    test(
      "a registered repository's row takes the owner and name its verified claims give it at each sign-in, so a name it gave up is no longer it",
      async () => {
        const { name, repository, boundRepo } = await ownedOrganization("renamed");
        const claims = (owner: string, repositoryName: string) => ({
          repository_id: boundRepo.immutableId,
          repository_owner_id: boundRepo.ownerImmutableId,
          repository: `${owner}/${repositoryName}`,
          workflow_ref: `${owner}/${repositoryName}/.github/workflows/pipeline.yml@refs/heads/main`,
        });
        const row = async () =>
          printedRows(
            await convex([
              "run",
              "--inline-query",
              `const r = (await ctx.db.query("codeRepositories").withIndex("by_creation_time").order("desc").take(256)).filter((r) => r.repositoryId === "${boundRepo.immutableId}"); return r.map(({ owner, name, organizationId }) => ({ owner, name, organizationId }))`,
            ]),
          );
        const organizationId = await organizationIdOf(name);
        await signedIn(claims(repository.owner, repository.name));
        expect(await row()).toEqual([{ owner: name, name: repository.name, organizationId }]);
        await signedIn(claims("new-owner", "new-name"));
        expect(await row()).toEqual([{ owner: "new-owner", name: "new-name", organizationId }]);
        expect((await provisionServerFor(person.sessionToken, name, repository)).body.value).toEqual(notOwned(repository));
        expect((await provisionServerFor(person.sessionToken, name, { owner: "new-owner", name: "new-name" })).body.value).toMatchObject({ status: "ready" });
        // A token GitHub didn't sign, or a job that may not sign in, renames nothing.
        await signIn(await idToken(claims("evil", "evil"), otherSigningKey));
        await signIn(await idToken({ ...claims("evil", "evil"), event_name: "pull_request" }));
        expect(await row()).toEqual([{ owner: "new-owner", name: "new-name", organizationId }]);
      },
      TIMEOUT,
    );

    test(
      "a deploy that registers a renamed repository again leaves the owner and name its verified claims gave it",
      async () => {
        const organizationName = `reseeded-${run}`;
        const repository = { repositoryId: `${run}-reseeded`, repositoryOwnerId: `${run}-reseeded-owner`, owner: organizationName, name: "before" };
        const seed = async () => {
          await convex(["run", "seed:organizationWithRepository", JSON.stringify({ organizationName, repository })]);
        };
        const row = async () =>
          printedRows(
            await convex([
              "run",
              "--inline-query",
              `const r = (await ctx.db.query("codeRepositories").withIndex("by_creation_time").order("desc").take(256)).filter((r) => r.repositoryId === "${repository.repositoryId}"); return r.map(({ owner, name }) => ({ owner, name }))`,
            ]),
          );
        await seed();
        expect(await row()).toEqual([{ owner: organizationName, name: "before" }]);
        await signedIn({
          repository_id: repository.repositoryId,
          repository_owner_id: repository.repositoryOwnerId,
          repository: `${organizationName}/after`,
          workflow_ref: `${organizationName}/after/.github/workflows/pipeline.yml@refs/heads/main`,
        });
        await seed();
        expect(await row()).toEqual([{ owner: organizationName, name: "after" }]);
      },
      TIMEOUT,
    );

    test(
      "a name two registered repositories carry picks neither",
      async () => {
        const { name, repository, boundRepo } = await ownedOrganization("twice");
        await registerRepository(name, { repositoryId: `${run}-p-twice-again`, repositoryOwnerId: `${run}-po-twice-again`, ...repository });
        expect((await provisionServerFor(person.sessionToken, name, repository)).body.value).toEqual({
          status: "refused",
          reason: `several registered code repositories are named ${name}/app-twice, so Jive picks none`,
        });
        expect(await boundTo(name)).toBe(boundRepo.immutableId);
      },
      TIMEOUT,
    );

    test(
      "no person is handed a self-hosted organization's admin key, its owner included, and its deploy job still is",
      async () => {
        const name = `person-selfhosted-${run}`;
        const boundRepo = {
          owner: name,
          name: "app-selfhosted",
          immutableId: numericHashOf(`person-selfhosted-repo:${run}`),
          ownerImmutableId: numericHashOf(`person-selfhosted-owner:${run}`),
        };
        await createOrganization(person.sessionToken, name, { hosting: "selfHosted", url: "https://own.example", adminKey: "own-admin-key" }, boundRepo);
        const repository = { owner: boundRepo.owner, name: boundRepo.name };
        const answer = await provisionServerFor(other.sessionToken, name, repository);
        expect(answer.body.value).toEqual(notOwned(repository));
        expect(JSON.stringify(answer.body)).not.toContain("own-admin-key");
        const owner = await provisionServerFor(person.sessionToken, name, repository);
        expect(owner.body).toMatchObject({
          status: "success",
          value: {
            status: "refused",
            reason: `the Convex server of ${name} is self-hosted: its owner supplied its admin key, so Jive hands it only to a deploy job`,
          },
        });
        expect(JSON.stringify(owner.body)).not.toContain("own-admin-key");
        expect(await boundTo(name)).toBe(boundRepo.immutableId);
        const { body } = await provisionServer(
          await signedIn({
            repository_id: boundRepo.immutableId,
            repository_owner_id: boundRepo.ownerImmutableId,
            repository: `${repository.owner}/${repository.name}`,
            workflow_ref: `${repository.owner}/${repository.name}/.github/workflows/pipeline.yml@refs/heads/main`,
          }),
          name,
        );
        expect(body.value).toMatchObject({ status: "ready", outputs: { hosting: "selfHosted", url: "https://own.example", adminKey: "own-admin-key" } });
        expect(JSON.stringify(body.logLines)).not.toContain("own-admin-key");
      },
      TIMEOUT,
    );

    test(
      "for an npm package the trusted publisher is the named pipeline's, its environment is required, and another account changes nothing on npm",
      async () => {
        const { name, repository } = await ownedOrganization("npm");
        await configureNpm(name);
        expect(await connectNpmSession(await organizationIdOf(name))).toMatchObject({ status: "connected" });
        const packageName = `@chaine.dance/person-${run}`;
        const askWith = (sessionToken: string, pipeline: Readonly<Record<string, unknown>>) =>
          provisionFor(sessionToken, { kind: KIND, instance: { packageName }, pipeline: { repository, ...pipeline } });
        const ask = (sessionToken: string, environment: string) => askWith(sessionToken, { environment });
        npm.packages.set(packageName, { maintainers: ["jive-test-account"], publishedBy: ["trust-p"] });
        const kept = npm.trust;
        npm.trust = [
          {
            id: "trust-p",
            type: "github",
            claims: { repository: `${repository.owner}/${repository.name}`, workflow_ref: { file: "pipeline.yml" }, environment: "release" },
          },
        ];
        const publishes = npm.publishes.length;
        const written = npm.trustRequests;
        try {
          expect((await ask(other.sessionToken, "release")).body.value).toEqual(notOwned(repository));
          expect((await askWith(person.sessionToken, {})).body.value).toMatchObject({
            status: "refused",
            reason: expect.stringContaining("registered for a GitHub Actions environment"),
          });
          for (const environment of ["", "has space", "a/b"]) {
            expect((await ask(person.sessionToken, environment)).body.value).toMatchObject({
              status: "refused",
              reason: expect.stringContaining("is named with 1 to 255"),
            });
          }
          const ready = await ask(person.sessionToken, "release");
          expect(ready.body.value).toEqual({ status: "ready", instanceId: expect.any(String), instance: { packageName } });
          expect(JSON.stringify(ready.body)).not.toContain(NPM_TOKEN);
          // Another environment isn't the publisher npm has, so it has to be written, which npm asks a person for.
          expect((await ask(person.sessionToken, "latest")).body.value).toMatchObject({
            status: "passkeyApproval",
            url: SECOND_FACTOR_PAGE,
            rpId: "www.npmjs.com",
          });
          const sibling = await registered(name, "npm-sibling");
          expect((await askWith(person.sessionToken, { repository: sibling, environment: "release" })).body.value).toEqual({
            status: "refused",
            reason: `${packageName} is provisioned for another code repository`,
          });
          expect(npm.publishes.length).toBe(publishes);
          expect(npm.trustRequests).toBe(written);
        } finally {
          npm.trust = kept;
        }
      },
      TIMEOUT,
    );

    test(
      "an organization a person creates names them its owner, and an account's own ownership lets it create no managed one",
      async () => {
        const { name } = await ownedOrganization("record");
        expect(await rowOf(name)).toMatchObject({ ownerAccountId: ownerId });
        // `other` owns an organization by now, which doesn't make it an account that may create a managed one.
        expect((await createOrganization(other.sessionToken, `others-second-${run}`, { hosting: "managed" })).body).toMatchObject({
          status: "error",
          errorData: "Managed organizations need billing details, which are coming soon. Create a self-hosted organization meanwhile.",
        });
      },
      TIMEOUT,
    );

    test(
      "a deploy records the platform admin as the owner of the registered organizations and of no other, and never over a recorded owner or on a row a person made",
      async () => {
        for (const name of ["jive-sh", "open-empires"]) expect(await rowOf(name)).toMatchObject({ ownerAccountId: ownerId });
        const unregistered = await run_([
          "bunx",
          "convex",
          "run",
          "organizations:recordRegisteredOwner",
          JSON.stringify({ organizationName: `ownerless-seeded-${run}` }),
        ]);
        expect(unregistered.exitCode).not.toBe(0);
        expect(unregistered.stderr).toContain("is not a registered organization");
        expect(await rowOf(`ownerless-seeded-${run}`)).not.toHaveProperty("ownerAccountId");

        // The whole table, with open-empires changed, as `convex import` keeps ids: no function can write these rows.
        const all = printedRows(await convex(["run", "--inline-query", `return await ctx.db.query("organizations").withIndex("by_creation_time").take(256)`]));
        const replace = async (rows: ReadonlyArray<unknown>) => {
          const file = resolve(SERVER_DIR, ".test-home", `organizations-${crypto.randomUUID()}.jsonl`);
          writeFileSync(file, rows.map((row) => `${JSON.stringify(row)}\n`).join(""));
          await convex(["import", "--table", "organizations", "--replace", "--yes", file]);
          rmSync(file);
        };
        const withOpenEmpires = (change: Record<string, unknown>) =>
          all.map((row) => (row["name"] === "open-empires" ? { ...Struct.omit(row, ["ownerAccountId"]), ...change } : row));
        const record = () => run_(["bunx", "convex", "run", "organizations:recordRegisteredOwner", JSON.stringify({ organizationName: "open-empires" })]);
        try {
          await replace(withOpenEmpires({ ownerAccountId: otherId }));
          expect((await record()).stdout.trim()).toBe("false");
          expect(await rowOf("open-empires")).toMatchObject({ ownerAccountId: otherId });

          await replace(withOpenEmpires({ createdByAccountId: otherId }));
          const made = await record();
          expect(made.exitCode).not.toBe(0);
          expect(made.stderr).toContain("was created by a person");
          expect(await rowOf("open-empires")).not.toHaveProperty("ownerAccountId");

          await replace(withOpenEmpires({}));
          expect((await record()).stdout.trim()).toBe("true");
          expect(await rowOf("open-empires")).toMatchObject({ ownerAccountId: ownerId });
        } finally {
          await replace(all);
        }
      },
      TIMEOUT,
    );

    test(
      "usage lists only the caller's own organizations",
      async () => {
        const usage = await new ConvexHttpClient(convexUrl).action(api.organizations.usage, { sessionToken: person.sessionToken });
        expect(usage.some(({ name }) => name === `person-owner-${run}`)).toBe(true);
        // Another account's organization, in Jive's team, and one with no owner.
        await importRows("organizations", [
          {
            name: `theirs-managed-${run}`,
            seeded: true,
            ownerAccountId: otherId,
            convexServer: { hosting: "managed", url: `${managementApi.url.origin}/deployment/theirs`, team: CONVEX_TEAM },
          },
          {
            name: `ownerless-managed-${run}`,
            seeded: true,
            convexServer: { hosting: "managed", url: `${managementApi.url.origin}/deployment/ownerless`, team: CONVEX_TEAM },
          },
        ]);
        usageRequests.length = 0;
        const again = await new ConvexHttpClient(convexUrl).action(api.organizations.usage, { sessionToken: person.sessionToken });
        expect(again.map(({ name }) => name)).toEqual(usage.map(({ name }) => name));
        expect(usageRequests).not.toContain("theirs");
        expect(usageRequests).not.toContain("ownerless");
      },
      TIMEOUT,
    );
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

  test(
    "a repository of jive-sh nobody registered joins jive-sh on its first sign-in, once, and its deploy job gets the npm token the deploy stored",
    async () => {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const { body } = await issue(await signedIn(jiveShClaims()), ["NPM_TOKEN"]);
        expect(body.status).toBe("success");
        expect(body.value).toEqual({ issued: { NPM_TOKEN: JIVE_SH_NPM_TOKEN }, refused: [] });
        // Convex returns the function's log lines with its answer: they name the job, never the token.
        expect(JSON.stringify(body.logLines)).not.toContain(JIVE_SH_NPM_TOKEN);
      }
      const joined = await convex([
        "run",
        "--inline-query",
        `return await ctx.db.query("codeRepositories").withIndex("by_github_ids", (q) => q.eq("repositoryId", "${JIVE_SH_REPOSITORY.repositoryId}")).take(256)`,
      ]);
      expect(joined.split("jive-abstract-organization")).toHaveLength(2);
    },
    TIMEOUT,
  );

  test(
    "a deploy job on another branch, or running a workflow other than the shared pipeline's main, signs in but gets no npm token",
    async () => {
      for (const { claims, reason } of [
        {
          claims: { ref: "refs/heads/feature" },
          reason: "only a job on the default branch, refs/heads/main, may hold it; this job runs on refs/heads/feature",
        },
        {
          claims: { job_workflow_ref: "jive-sh/jive-abstract-organization/.github/workflows/pipeline.yml@refs/heads/main" },
          reason: "only a job of Jive's shared pipeline",
        },
        {
          claims: { job_workflow_ref: "jive-sh/jive/.github/workflows/reusable-pipeline.yml@refs/heads/try-something" },
          reason: "only a job of Jive's shared pipeline",
        },
      ]) {
        const { body } = await issue(await signedIn(jiveShClaims(claims)), ["NPM_TOKEN"]);
        expect(JSON.stringify(body)).not.toContain(JIVE_SH_NPM_TOKEN);
        expect(JSON.stringify(body.value)).toContain(`"reason":"Jive refuses npm's credential: `);
        expect(body.value).toEqual({ issued: {}, refused: [{ variable: "NPM_TOKEN", reason: expect.stringContaining(reason) }] });
      }
    },
    TIMEOUT,
  );

  test(
    "a fork's pull request, or a repository of a GitHub account no organization is bound to, gets no session to ask with",
    async () => {
      expect((await signIn(await idToken(jiveShClaims({ event_name: "pull_request", ref: "refs/pull/7/merge" })))).body.value).toMatchObject({
        status: "refused",
        reason: expect.stringContaining("a pull_request run may not sign in"),
      });
      expect((await signIn(await idToken(jiveShClaims({ repository_owner_id: "424242", repository_id: "424243" })))).body.value).toMatchObject({
        status: "refused",
        reason: expect.stringContaining("is not a GitHub account an organization registered with Jive"),
      });
    },
    TIMEOUT,
  );

  test(
    "a variable no connector provides is refused by name beside the ones issued, and a made-up token or a person's session gets nothing",
    async () => {
      const { body } = await issue(await signedIn(jiveShClaims()), ["NPM_TOKEN", "CLOUDFLARE_API_TOKEN", "NPM_TOKEN"]);
      expect(body.value).toEqual({
        issued: { NPM_TOKEN: JIVE_SH_NPM_TOKEN },
        refused: [{ variable: "CLOUDFLARE_API_TOKEN", reason: "no connector Jive holds provides CLOUDFLARE_API_TOKEN; set it as a secret of the repository" }],
      });
      const person = await registerAccount(new ConvexHttpClient(convexUrl), await createSoftwarePasskey("jive.sh"));
      for (const sessionToken of ["jive_not-a-token", person.sessionToken]) {
        expect((await issue(sessionToken, ["NPM_TOKEN"])).body.value).toEqual({
          issued: {},
          refused: [
            {
              variable: "NPM_TOKEN",
              reason: "the session token opens no live pipeline session; the deploy job signs in with its GitHub Actions ID token (pipelineSessions:signIn)",
            },
          ],
        });
      }
    },
    TIMEOUT,
  );

  test(
    "an organization that never connected npm is refused, naming it",
    async () => {
      const sessionToken = await signedIn({
        repository_id: "1475377365",
        repository_owner_id: "262308468",
        repository: "open-empires/open-empires-organization",
        workflow_ref: "open-empires/open-empires-organization/.github/workflows/pipeline.yml@refs/heads/main",
      });
      expect((await issue(sessionToken, ["NPM_TOKEN"])).body.value).toEqual({
        issued: {},
        refused: [{ variable: "NPM_TOKEN", reason: "the organization open-empires has not connected an npm account to Jive" }],
      });
    },
    TIMEOUT,
  );
});
