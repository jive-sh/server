import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { convexTest, type TestConvex } from "convex-test";
import type { FunctionArgs } from "convex/server";
import { digitalOceanOAuth } from "jive-connector-digitalocean";
import { api, components } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import schema from "../convex/schema";
import { sha256Hex } from "../convex/model/tokens";
import computeSchema from "../node_modules/jive-connector-digitalocean/dist/component/schema";
import { Option } from "effect";
import { nthOf, rememberVariables } from "./support/calls";

/**
 * `computeWorkers` in front of the real DigitalOcean component, whose gate checks every grant, and a fake DigitalOcean
 * on this machine for the few calls a refused worker makes before its grant is checked.
 */

const COMPONENT = "../node_modules/jive-connector-digitalocean/dist/component";
const OWNER_TOKEN = "compute-test-owner";
const MEMBER_TOKEN = "compute-test-member";
const PIPELINE_TOKEN = "compute-test-pipeline";
const OTHER_PIPELINE_TOKEN = "compute-test-other-pipeline";
const SPEC = {
  pool: "jive-compute-test",
  name: "boot-none",
  image: "alpine:3.20",
  command: ["true"],
  environment: {},
  cpus: 1,
  memoryGib: 1,
  filesystems: [],
  network: { kind: "none" as const },
  timeoutSeconds: 600,
};
const restoreVariables = rememberVariables(["CONNECTION_KEY", "WORKER_REPORT_URL", "DIGITALOCEAN_API_URL", "DIGITALOCEAN_OAUTH_URL"]);

/** DigitalOcean as these tests need it: two teams' sign-ins, their accounts, and nothing in them. */
const fake = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/oauth/token") {
      const code = Option.getOrThrow(Option.fromNullOr(new URLSearchParams(await request.text()).get("code")));
      return Response.json({ access_token: `token-${code}`, refresh_token: `refresh-${code}`, expires_in: 3600, scope: digitalOceanOAuth.scopes.join(" ") });
    }
    const team = Option.getOrThrow(Option.fromNullOr(request.headers.get("authorization"))).replace("Bearer token-", "");
    if (url.pathname === "/v2/account") return Response.json({ account: { team: { uuid: `team-${team}`, name: `Team ${team}` } } });
    if (url.pathname === "/v2/droplets") return Response.json({ droplets: [] });
    if (url.pathname === "/v2/nfs") return Response.json({ shares: [] });
    return Response.json({ message: "no fake" }, { status: 418 });
  },
});

let t: TestConvex<typeof schema>;
let organization: Id<"organizations">;
let repository: Id<"codeRepositories">;

const connect = async (code: string) => {
  const blob = JSON.stringify({
    code,
    verifier: "v".repeat(43),
    redirectUri: "https://adventurous-viper-740.convex.site/connectors/oauth/callback",
    inputs: { region: "atl1" },
  });
  const answer = await t.action(components.computeDigitalOcean.connection.connect, {
    organization,
    reach: ["*"],
    requested: [
      { provider: "compute", resourceType: "worker" },
      { provider: "compute", resourceType: "filesystem" },
    ],
    blob,
  });
  if (answer.status !== "connected") throw new Error(JSON.stringify(answer));
  return answer.connection;
};
const identity = (sessionToken: string) => ({ sessionToken, organizationName: "acme" });
const run = (
  sessionToken: string,
  spec: { readonly pool: string } | { readonly filesystems: Array<{ filesystem: string; path: string }> } | Record<string, never> = {},
) => t.action(api.computeWorkers.run, { ...identity(sessionToken), spec: { ...SPEC, ...spec } });
const runThrough = (connection: string) => t.action(api.computeWorkers.run, { ...identity(OWNER_TOKEN), connection, spec: SPEC });
const allow = (
  sessionToken: string,
  holder: { repository: Id<"codeRepositories"> } | { account: "self" },
  grants: FunctionArgs<typeof api.computeWorkers.allow>["grants"],
) => t.action(api.computeWorkers.allow, { ...identity(sessionToken), holder, grants });
const RUN_POOL = { resourceType: "worker", instance: "jive-compute-test", permission: "run" };
/** What a worker is refused with once its grant was found: the deployment has no report route set. */
const PAST_THE_GRANT = "WORKER_REPORT_URL";

beforeAll(() => {
  process.env["CONNECTION_KEY"] = `1:${btoa(String.fromCharCode(...new Uint8Array(32).fill(9)))}`;
  process.env["DIGITALOCEAN_API_URL"] = `${fake.url.origin}/v2`;
  process.env["DIGITALOCEAN_OAUTH_URL"] = `${fake.url.origin}/oauth`;
});
afterAll(() => {
  fake.stop(true);
  restoreVariables();
});

beforeEach(async () => {
  delete process.env["WORKER_REPORT_URL"];
  t = convexTest(schema, {
    "../convex/_generated/api.js": () => import("../convex/_generated/api.js"),
    "../convex/computeWorkers.ts": () => import("../convex/computeWorkers"),
  });
  t.registerComponent("computeDigitalOcean", computeSchema, {
    "../compute/_generated/api.ts": () => import(`${COMPONENT}/_generated/api`),
    "../compute/connection.ts": () => import(`${COMPONENT}/connection`),
    "../compute/workers.ts": () => import(`${COMPONENT}/workers`),
    "../compute/filesystems.ts": () => import(`${COMPONENT}/filesystems`),
    "../compute/records.ts": () => import(`${COMPONENT}/records`),
    "../compute/reports.ts": () => import(`${COMPONENT}/reports`),
  });
  const hashes = await Promise.all([OWNER_TOKEN, MEMBER_TOKEN, PIPELINE_TOKEN, OTHER_PIPELINE_TOKEN].map(sha256Hex));
  const now = Date.now();
  ({ organization, repository } = await t.run(async ({ db }) => {
    const organization = await db.insert("organizations", { name: "acme", seeded: true });
    const other = await db.insert("organizations", { name: "elsewhere", seeded: true });
    for (const [index, role] of (["owner", "member"] as const).entries()) {
      const accountId = await db.insert("accounts", { username: role, webAuthnUserId: role, createdAt: now });
      await db.insert("sessions", { accountId, tokenHash: nthOf(hashes, index), origin: "browser", createdAt: now, expiresAt: now + 60_000 });
      await db.insert("organizationMemberships", { organizationId: organization, accountId, role });
    }
    const job = {
      ref: "refs/heads/main",
      refProtected: true,
      eventName: "push" as const,
      jobWorkflowRef: "jive-sh/jive/.github/workflows/reusable-pipeline.yml@refs/heads/main",
    };
    const repository = await db.insert("codeRepositories", {
      organizationId: organization,
      repositoryId: "1",
      repositoryOwnerId: "10",
      owner: "acme",
      name: "site",
    });
    const elsewhere = await db.insert("codeRepositories", {
      organizationId: other,
      repositoryId: "2",
      repositoryOwnerId: "20",
      owner: "elsewhere",
      name: "site",
    });
    for (const [index, codeRepositoryId] of [repository, elsewhere].entries()) {
      await db.insert("pipelineSessions", {
        codeRepositoryId,
        tokenHash: nthOf(hashes, 2 + index),
        repository: { owner: "acme", name: "site" },
        environment: "latest",
        workflowFile: "pipeline.yml",
        job,
        createdAt: now,
        expiresAt: now + 60_000,
      });
    }
    return { organization, repository };
  }));
  await connect("acme");
});

test("an owner runs nothing until granted, then gets past the grant", async () => {
  expect(await run(OWNER_TOKEN)).toMatchObject({ status: "refused", reason: expect.stringContaining("no grant") });
  expect(await allow(OWNER_TOKEN, { account: "self" }, [RUN_POOL])).toMatchObject({ status: "allowed" });
  expect(await run(OWNER_TOKEN)).toMatchObject({ status: "refused", reason: expect.stringContaining(PAST_THE_GRANT) });
});

test("a pipeline of the organization's own repository runs nothing until an owner grants that repository", async () => {
  expect(await run(PIPELINE_TOKEN)).toMatchObject({ status: "refused", reason: expect.stringContaining("no grant") });
  expect(await allow(OWNER_TOKEN, { repository }, [RUN_POOL])).toMatchObject({ status: "allowed", holder: `repository:${repository}` });
  expect(await run(PIPELINE_TOKEN)).toMatchObject({ status: "refused", reason: expect.stringContaining(PAST_THE_GRANT) });
});

test("a worker call never writes a grant: what it sends doesn't let the next call through", async () => {
  await run(PIPELINE_TOKEN, { pool: "other-pool" });
  await run(PIPELINE_TOKEN, { filesystems: [{ filesystem: "jive-compute-test/cache", path: "/cache" }] });
  expect(await run(PIPELINE_TOKEN)).toMatchObject({ status: "refused", reason: expect.stringContaining("no grant") });
});

test("a pipeline may not grant, a member may not run, and another organization's pipeline is refused", async () => {
  expect(await allow(PIPELINE_TOKEN, { repository }, [RUN_POOL])).toMatchObject({ status: "refused" });
  expect(await run(MEMBER_TOKEN)).toMatchObject({ status: "refused", reason: "This session may not run compute for this organization." });
  expect(await run(OTHER_PIPELINE_TOKEN)).toMatchObject({ status: "refused", reason: "This session may not run compute for this organization." });
  expect(await run("no-such-session")).toMatchObject({ status: "refused" });
});

test("a volume the worker wasn't granted to mount is refused", async () => {
  process.env["WORKER_REPORT_URL"] = "https://acme.convex.site/connectors/compute/digitalocean/worker-report";
  await allow(OWNER_TOKEN, { repository }, [RUN_POOL]);
  expect(await run(PIPELINE_TOKEN, { filesystems: [{ filesystem: "jive-compute-test/cache", path: "/cache" }] })).toMatchObject({
    status: "refused",
    reason: expect.stringContaining("may not mount jive-compute-test/cache"),
  });
});

test("get and remove need run on the exact worker, not only its pool", async () => {
  await allow(OWNER_TOKEN, { repository }, [RUN_POOL]);
  const get = () => t.action(api.computeWorkers.get, { ...identity(PIPELINE_TOKEN), id: "jive-compute-test/boot-none" });
  const remove = () => t.action(api.computeWorkers.remove, { ...identity(PIPELINE_TOKEN), id: "jive-compute-test/boot-none" });
  expect(await get()).toMatchObject({ status: "refused" });
  expect(await remove()).toMatchObject({ status: "refused" });
  await allow(OWNER_TOKEN, { repository }, [RUN_POOL, { resourceType: "worker", instance: "jive-compute-test/boot-none", permission: "run" }]);
  expect(await get()).toMatchObject({ status: "missing" });
  expect(await remove()).toMatchObject({ status: "missing" });
});

test("with several connections one must be named, and only the organization's own", async () => {
  const second = await connect("labs");
  expect(await run(OWNER_TOKEN)).toMatchObject({ status: "refused", reason: "The organization has several DigitalOcean connections; name one." });
  expect(await runThrough("not-a-connection")).toMatchObject({ status: "refused", reason: "That isn't one of the organization's DigitalOcean connections." });
  expect(await runThrough(second)).toMatchObject({ status: "refused", reason: expect.stringContaining("no grant") });
});

test("the qualified connection ID from the organization catalog can select a compute connection", async () => {
  const second = await connect("labs");
  expect(await runThrough("computeDigitalOcean:" + second)).toMatchObject({ status: "refused", reason: expect.stringContaining("no grant") });
  expect(await runThrough("gitHostGithub:" + second)).toMatchObject({
    status: "refused",
    reason: "That isn't one of the organization's DigitalOcean connections.",
  });
});

test("a compute grant with an immutable ID is refused without replacing existing grants", async () => {
  expect(await allow(OWNER_TOKEN, { repository }, [RUN_POOL])).toMatchObject({ status: "allowed" });
  const pinned = { resourceType: "worker", instance: "jive-compute-test/boot-none", permission: "run", immutableId: "other" };
  expect(await allow(OWNER_TOKEN, { repository }, [pinned])).toMatchObject({ status: "refused" });
  expect(await run(PIPELINE_TOKEN)).toMatchObject({ status: "refused", reason: expect.stringContaining(PAST_THE_GRANT) });
});

test("volume mutations require their own persistently granted permissions", async () => {
  const caller = identity(PIPELINE_TOKEN);
  const volume = { pool: "jive-compute-test", name: "cache", region: "atl1", sizeGib: 50 };
  await allow(OWNER_TOKEN, { repository }, [RUN_POOL]);
  expect(await t.action(api.computeWorkers.createVolume, { ...caller, spec: volume })).toMatchObject({
    status: "refused",
    reason: expect.stringContaining("administer"),
  });
  expect(await t.action(api.computeWorkers.removeVolume, { ...caller, id: "jive-compute-test/cache" })).toMatchObject({
    status: "refused",
    reason: expect.stringContaining("administer"),
  });
});
