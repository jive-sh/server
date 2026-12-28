import { afterEach, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { credentialFor } from "jive-connector-digitalocean";
import { api, components, internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { sha256Hex } from "../convex/model/tokens";
import schema from "../convex/schema";
import accountKeysSchema from "../convex/components/accountKeys/schema";
import computeSchema from "../node_modules/jive-connector-digitalocean/dist/component/schema";
import { Option, Schema } from "effect";
import { answerRequests, emptyResponse, fieldsOf, firstOf, matched, present, rememberVariables } from "./support/calls";

const DEPLOYMENT = "https://new-deployment.example";
const MANAGED_KEY = "fixture-managed-deploy-key";
const SELF_HOSTED_KEY = "fixture-self-hosted-admin-key";
const IMAGE = `ghcr.io/jive-sh/bootstrap@sha256:${"a".repeat(64)}`;
const HOLDER = "service:organization-bootstrap";
const POOL = "organization-bootstrap";
const SESSION = "test-organization-bootstrap";
const TOKEN = "fake-team-token";
const CONVEX_FAKE = "https://convex-management.example";
const DO_FAKE = "https://digitalocean.example";
const WORKER_SCOPES = credentialFor({ requested: [{ provider: "compute", resourceType: "worker" }] }).request.scopes.join(" ");
/** What puts the variables and the network back as they were, for each change of them. */
const restores: Array<() => void> = [];

function environment(values: Readonly<Record<string, string>>) {
  restores.push(rememberVariables(Object.keys(values)));
  Object.assign(process.env, values);
}

afterEach(() => {
  for (const restore of restores.splice(0).reverse()) restore();
});
const decodeKeyRequest = Schema.decodeUnknownSync(Schema.Struct({ allowedActions: Schema.Array(Schema.String), expiresAt: Schema.Number }));
const decodeDroplet = Schema.decodeUnknownSync(Schema.Struct({ name: Schema.String, tags: Schema.Array(Schema.String), user_data: Schema.String }));

/** What the fakes start with: what the deployment runs already, whether DigitalOcean's answer is lost, and whether compute is granted. */
const USUAL: { readonly moduleHashes: ReadonlyArray<unknown>; readonly loseDropletResponse: boolean; readonly grant: boolean } = {
  moduleHashes: [],
  loseDropletResponse: false,
  grant: true,
};

async function fixture(situation = USUAL) {
  const t = convexTest(schema, {
    "../convex/_generated/api.js": () => import("../convex/_generated/api.js"),
    "../convex/billing.ts": () => import("../convex/billing"),
    "../convex/organizations.ts": () => import("../convex/organizations"),
    "../convex/organizationCreations.ts": () => import("../convex/organizationCreations"),
    "../convex/organizationBootstraps.ts": () => import("../convex/organizationBootstraps"),
  });
  const component = "../node_modules/jive-connector-digitalocean/dist/component";
  t.registerComponent("computeDigitalOcean", computeSchema, {
    "../compute/_generated/api.ts": () => import(`${component}/_generated/api`),
    "../compute/connection.ts": () => import(`${component}/connection`),
    "../compute/workers.ts": () => import(`${component}/workers`),
    "../compute/records.ts": () => import(`${component}/records`),
  });
  t.registerComponent("accountKeys", accountKeysSchema, {
    "../accountKeys/_generated/api.ts": () => import("../convex/components/accountKeys/_generated/api"),
    "../accountKeys/convexServer.ts": () => import("../convex/components/accountKeys/convexServer"),
  });

  const now = Date.now();
  const accountId = await t.run(async (ctx) => {
    const accountId = await ctx.db.insert("accounts", { username: "admin", webAuthnUserId: "bootstrap", createdAt: now, platformRole: "admin" });
    await ctx.db.insert("sessions", {
      accountId,
      tokenHash: await sha256Hex(SESSION),
      origin: "browser",
      createdAt: now,
      expiresAt: now + 60_000,
    });
    return accountId;
  });

  const writes = { projects: 0, deployments: 0, keys: 0, droplets: 0 };
  const userData: string[] = [];
  /** The one droplet made: none before that. */
  const droplets: Array<{
    readonly id: number;
    readonly name: string;
    readonly status: string;
    readonly tags: ReadonlyArray<string>;
    readonly region: { readonly slug: string };
  }> = [];
  const deployment = { name: "new-deployment", deploymentType: "prod", deploymentUrl: DEPLOYMENT, kind: "cloud", reference: "production" };
  environment({
    CONVEX_TEAM_ACCESS_TOKEN: TOKEN,
    CONVEX_TEAM_ID: "42",
    CONVEX_MANAGEMENT_API_URL: `${CONVEX_FAKE}/v1`,
    DIGITALOCEAN_API_URL: `${DO_FAKE}/v2`,
    DIGITALOCEAN_OAUTH_URL: `${DO_FAKE}/oauth`,
    CONNECTION_KEY: `1:${btoa(String.fromCharCode(...new Uint8Array(32).fill(9)))}`,
    WORKER_REPORT_URL: "https://report.example/result",
  });
  restores.push(
    answerRequests(async (request) => {
      const url = new URL(request.url);
      const response = (body: unknown) => Response.json(body);
      if (url.origin === CONVEX_FAKE) {
        expect(Option.fromNullOr(request.headers.get("authorization"))).toEqual(Option.some(`Bearer ${TOKEN}`));
        if (url.pathname === "/v1/token_details") return response({ type: "teamToken", teamId: 42 });
        if (url.pathname === "/v1/teams/42/projects/jive-server") return response({ id: 1, slug: "jive-server" });
        if (url.pathname === "/v1/projects/1/list_deployments") return response([{ ...deployment, name: "central" }]);
        if (url.pathname === "/v1/teams/42/projects/new-org") return writes.projects === 0 ? emptyResponse(404) : response({ id: 2, slug: "new-org" });
        if (url.pathname === "/v1/teams/42/create_project") {
          writes.projects++;
          return response({ id: 2, slug: "new-org" });
        }
        if (url.pathname === "/v1/projects/2/list_deployments") return response(writes.deployments === 0 ? [] : [deployment]);
        if (url.pathname === "/v1/projects/2/create_deployment") {
          writes.deployments++;
          return response(deployment);
        }
        if (url.pathname === "/v1/deployments/new-deployment/create_deploy_key") {
          writes.keys++;
          const { allowedActions, expiresAt } = decodeKeyRequest(await request.json());
          expect(allowedActions).toContain("deployment:env:write");
          expect(expiresAt).toBeGreaterThan(now);
          return response({ deployKey: MANAGED_KEY });
        }
      }
      if (url.origin === DEPLOYMENT && url.pathname === "/api/get_config_hashes") {
        expect(Option.fromNullOr(request.headers.get("authorization"))).toEqual(Option.some(`Convex ${MANAGED_KEY}`));
        return response({ moduleHashes: situation.moduleHashes });
      }
      if (url.origin === DEPLOYMENT && url.pathname === "/api/v1/list_usage_limits") {
        expect(Option.fromNullOr(request.headers.get("authorization"))).toEqual(Option.some(`Convex ${TOKEN}`));
        return response({ usageLimits: [] });
      }
      if (url.origin === DEPLOYMENT && url.pathname === "/api/v1/create_usage_limit") {
        expect(Option.fromNullOr(request.headers.get("authorization"))).toEqual(Option.some(`Convex ${TOKEN}`));
        const input = fieldsOf(await request.json());
        return response({ usageLimit: { id: crypto.randomUUID(), ...input } });
      }
      if (url.origin === DO_FAKE) {
        if (url.pathname === "/oauth/token")
          return response({ access_token: "fake-access-token", refresh_token: "fake-refresh-token", expires_in: 3600, scope: WORKER_SCOPES });
        if (url.pathname === "/v2/account") return response({ account: { team: { uuid: "jive-compute", name: "Jive compute" } } });
        if (url.pathname === "/v2/sizes")
          return response({ sizes: [{ slug: "fixture", vcpus: 1, memory: 2048, price_hourly: 1, regions: ["atl1"], available: true }] });
        if (url.pathname === "/v2/tags") return response({});
        if (url.pathname === "/v2/firewalls") return response({ firewall: { id: "fixture-firewall", name: "fixture", droplet_ids: [] } });
        if (url.pathname === "/v2/droplets" && request.method === "POST") {
          writes.droplets++;
          const { name, tags, user_data } = decodeDroplet(await request.json());
          userData.push(user_data);
          const droplet = { id: 1, name, status: "active", tags, region: { slug: "atl1" } };
          droplets.splice(0, 1, droplet);
          if (situation.loseDropletResponse) throw new Error("Fake DigitalOcean accepted the POST but disconnected.");
          return response({ droplet });
        }
        if (url.pathname === "/v2/droplets/1" && request.method === "GET") return response({ droplet: firstOf(droplets) });
        if (url.pathname === "/v2/droplets") return response({ droplets });
        if (request.method === "DELETE") return emptyResponse(204);
      }
      throw new Error(`Unexpected local fixture request ${request.method} ${url.origin}${url.pathname}`);
    }),
  );

  const computeOrganization = await t.run((ctx) => ctx.db.insert("organizations", { name: "jive-compute-fixture" }));
  const connected = await t.action(components.computeDigitalOcean.connection.connect, {
    organization: computeOrganization,
    reach: ["*"],
    requested: [{ provider: "compute", resourceType: "worker" }],
    blob: JSON.stringify({ code: "fixture", verifier: "v".repeat(43), redirectUri: "https://report.example/callback", inputs: { region: "atl1" } }),
  });
  if (connected.status !== "connected") throw new Error(JSON.stringify(connected));
  if (situation.grant) {
    await t.mutation(components.computeDigitalOcean.connection.allow, {
      connection: connected.connection,
      organization: computeOrganization,
      holder: HOLDER,
      grants: [{ resourceType: "worker", instance: POOL, permission: "run" }],
    });
  }
  environment({
    ORGANIZATION_BOOTSTRAP_COMPUTE: JSON.stringify({
      organization: computeOrganization,
      connection: connected.connection,
      holder: HOLDER,
      pool: POOL,
      image: IMAGE,
      abstractVersion: "0.25.0",
    }),
  });

  const rowOf = async (name: string) => {
    const row = await present(
      t.run((ctx) =>
        ctx.db
          .query("organizations")
          .withIndex("by_name", (q) => q.eq("name", name))
          .unique(),
      ),
    );
    return row;
  };
  const createManaged = () => t.action(api.organizations.create, { sessionToken: SESSION, name: "new-org", convexServer: { hosting: "managed" } });
  const bootstrap = (organizationId: Id<"organizations">) => t.action(internal.organizationBootstraps.run, { organizationId });
  return { t, accountId, writes, userData, rowOf, createManaged, bootstrap };
}

test("managed create schedules one scoped worker despite concurrent bootstrap and organization creation retries", async () => {
  const { t, writes, userData, rowOf, createManaged, bootstrap } = await fixture();
  const created = await createManaged();
  const row = await rowOf(created.name);
  await Promise.all([bootstrap(row._id), bootstrap(row._id), createManaged()]);
  await t.finishAllScheduledFunctions(() => {});
  expect(writes).toEqual({ projects: 1, deployments: 1, keys: 1, droplets: 1 });
  expect(Option.getOrThrow(Option.fromNullishOr((await rowOf(created.name)).templateBootstrap))).toEqual({
    status: "submitted",
    workerId: `${POOL}/org-${row._id}`,
  });
  expect(firstOf(userData)).toContain(IMAGE);
  const environment = atob(firstOf(Option.getOrThrow(matched(firstOf(userData), /echo '([^']+)' \| base64 -d > \/run\/jive\/task.env/))));
  expect(environment).toContain(`CONVEX_DEPLOY_KEY=${MANAGED_KEY}`);
  expect(environment).toContain("JIVE_BOOTSTRAP_ABSTRACT_VERSION=0.25.0");
  expect(environment).toContain("JIVE_BOOTSTRAP_REQUIRE_EMPTY_DEPLOYMENT=1");
  expect(environment).not.toContain(TOKEN);

  await t.run((ctx) => ctx.db.delete(row._id));
  await createManaged();
  await t.finishAllScheduledFunctions(() => {});
  expect(writes).toEqual({ projects: 1, deployments: 1, keys: 1, droplets: 1 });
});

test("a nonempty deployment gets no worker on creation or retry", async () => {
  const { t, writes, rowOf, createManaged, bootstrap } = await fixture({ ...USUAL, moduleHashes: [{ path: "http.js", hash: "existing" }] });
  const { name } = await createManaged();
  await bootstrap((await rowOf(name))._id);
  await t.finishAllScheduledFunctions(() => {});
  await createManaged();
  expect(Option.getOrThrow(Option.fromNullishOr((await rowOf(name)).templateBootstrap))).toEqual({ status: "refused", reason: "targetNotEmpty" });
  expect(writes.droplets).toBe(0);
});

test("an accepted droplet request with a lost response is never submitted again", async () => {
  const { t, writes, rowOf, createManaged, bootstrap } = await fixture({ ...USUAL, loseDropletResponse: true });
  const { name } = await createManaged();
  const { _id } = await rowOf(name);
  await t.finishAllScheduledFunctions(() => {});
  await Promise.all([bootstrap(_id), bootstrap(_id), createManaged()]);
  expect(writes.droplets).toBe(1);
  expect(writes.keys).toBe(1);
});

test("a repository-bound target is refused before any credential is minted", async () => {
  const { t, writes, rowOf, bootstrap } = await fixture();
  const organizationId = await t.run(async ({ db }) => {
    const id = await db.insert("organizations", { name: "already-bound", templateBootstrap: { status: "queued", url: DEPLOYMENT } });
    const repo = await db.insert("codeRepositories", { organizationId: id, repositoryId: "1", repositoryOwnerId: "2", owner: "owner", name: "infra" });
    await db.patch(id, { convexServer: { hosting: "managed", url: DEPLOYMENT, team: 42, codeRepositoryId: repo } });
    return id;
  });
  await bootstrap(organizationId);
  expect(Option.getOrThrow(Option.fromNullishOr((await rowOf("already-bound")).templateBootstrap))).toEqual({ status: "refused", reason: "targetChanged" });
  expect(writes.keys).toBe(0);
  expect(writes.droplets).toBe(0);
});

test("a worker cannot bypass the scoped compute grant", async () => {
  const { t, writes, rowOf, createManaged } = await fixture({ ...USUAL, grant: false });
  const { name } = await createManaged();
  await t.finishAllScheduledFunctions(() => {});
  expect(Option.getOrThrow(Option.fromNullishOr((await rowOf(name)).templateBootstrap))).toEqual({ status: "refused", reason: "workerRefused" });
  expect(writes.droplets).toBe(0);
});

test("self-hosted creation keeps its admin key in accountKeys and allocates no compute", async () => {
  const { t, writes, userData, rowOf, bootstrap } = await fixture();
  const name = "self-hosted";
  await t.action(api.organizations.create, {
    sessionToken: SESSION,
    name,
    convexServer: { hosting: "selfHosted", url: "https://self-hosted.example", adminKey: SELF_HOSTED_KEY },
  });
  const row = await rowOf(name);
  expect(Option.fromNullishOr(row.templateBootstrap)).toEqual(Option.none());
  const credential = await present(t.action(components.accountKeys.convexServer.credential, { organizationId: row._id }));
  expect(credential.credential).toBe(SELF_HOSTED_KEY);
  expect(JSON.stringify(row)).not.toContain(SELF_HOSTED_KEY);
  await bootstrap(row._id);
  expect(userData).toEqual([]);
  expect(writes.droplets).toBe(0);
});

test("a committed claim survives an action that stops before recording any outcome", async () => {
  const { t, writes, rowOf, bootstrap } = await fixture();
  const organizationId = await t.run(({ db }) =>
    db.insert("organizations", {
      name: "interrupted",
      convexServer: { hosting: "managed", url: DEPLOYMENT, team: 42 },
      templateBootstrap: { status: "queued", url: DEPLOYMENT },
    }),
  );
  expect(await present(t.mutation(internal.organizationBootstraps.claim, { organizationId }))).toEqual({
    name: "interrupted",
    url: DEPLOYMENT,
    team: 42,
  });
  await bootstrap(organizationId);
  expect(Option.getOrThrow(Option.fromNullishOr((await rowOf("interrupted")).templateBootstrap))).toMatchObject({ status: "claimed" });
  expect(writes.keys).toBe(0);
  expect(writes.droplets).toBe(0);
});

test("retrying creation can queue bootstrap for an empty managed organization from before bootstrap existed", async () => {
  const { t, accountId, rowOf, createManaged } = await fixture();
  const name = "new-org";
  await t.run(async ({ db }) => {
    const organizationId = await db.insert("organizations", {
      name,
      createdByAccountId: accountId,
      ownerAccountId: accountId,
      convexServer: { hosting: "managed", url: DEPLOYMENT, team: 42 },
    });
    await db.insert("organizationMemberships", { organizationId, accountId, role: "owner" });
    await db.insert("organizationCreations", {
      name,
      accountId,
      projectRequested: true,
      deploymentRequested: true,
      project: { id: 2, slug: name, team: 42 },
    });
  });
  const created = await Promise.all([createManaged(), createManaged()]);
  expect(created).toEqual([
    { name, convexServer: { hosting: "managed", url: DEPLOYMENT } },
    { name, convexServer: { hosting: "managed", url: DEPLOYMENT } },
  ]);
  await t.finishAllScheduledFunctions(() => {});
  expect(Option.fromNullishOr((await rowOf(name)).templateBootstrap)).not.toEqual(Option.none());
  expect(
    await present(
      t.run(async ({ db }) =>
        Option.getOrThrow(
          Option.fromNullishOr(
            (
              await present(
                db
                  .query("organizationCreations")
                  .withIndex("by_name", (q) => q.eq("name", name))
                  .unique(),
              )
            ).bootstrapQueued,
          ),
        ),
      ),
    ),
  ).toBe(true);
});
