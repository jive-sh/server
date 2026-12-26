import { afterEach, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { digitalOceanOAuth } from "jive-connector-digitalocean";
import { api, components, internal } from "../convex/_generated/api";
import { sha256Hex } from "../convex/model/tokens";
import schema from "../convex/schema";
import computeSchema from "../node_modules/jive-connector-digitalocean/dist/component/schema";
import { printedText } from "./support/calls";
import { Option } from "effect";

/** What this server records of packages, posts, compute grants and its own registered organizations, and what it doesn't. */

const COMPONENT = "../node_modules/jive-connector-digitalocean/dist/component";
const realFetch = globalThis.fetch;
const variables = ["CONNECTION_KEY", "DIGITALOCEAN_API_URL", "DIGITALOCEAN_OAUTH_URL"];
const before = Object.fromEntries(Object.entries(process.env).filter(([name]) => variables.includes(name)));
afterEach(() => {
  globalThis.fetch = realFetch;
  for (const name of variables) delete process.env[name];
  Object.assign(process.env, before);
});
const answerWith = (answer: (url: URL) => Response) => {
  globalThis.fetch = Object.assign((input: string | URL | Request) => Promise.resolve(answer(new URL(new Request(input).url))), {
    preconnect: realFetch.preconnect,
  });
};

const setUp = () =>
  convexTest(schema, {
    "../convex/_generated/api.js": () => import("../convex/_generated/api.js"),
    "../convex/computeWorkers.ts": () => import("../convex/computeWorkers"),
    "../convex/deploys.ts": () => import("../convex/deploys"),
    "../convex/feedback.ts": () => import("../convex/feedback"),
    "../convex/linkedDevices.ts": () => import("../convex/linkedDevices"),
    "../convex/organizations.ts": () => import("../convex/organizations"),
    "../convex/packageIndex.ts": () => import("../convex/packageIndex"),
    "../convex/seed.ts": () => import("../convex/seed"),
    "../convex/ssh.ts": () => import("../convex/ssh"),
    "../convex/workflowCatalogIndex.ts": () => import("../convex/workflowCatalogIndex"),
  });

/** An account signed in with the session token it is given. */
async function signedIn(t: ReturnType<typeof setUp>, sessionToken: string) {
  const now = Date.now();
  const tokenHash = await sha256Hex(sessionToken);
  return await t.run(async ({ db }) => {
    const accountId = await db.insert("accounts", { username: "owner", webAuthnUserId: "owner", createdAt: now });
    await db.insert("sessions", { accountId, tokenHash, origin: "browser", createdAt: now, expiresAt: now + 60_000 });
    return accountId;
  });
}

test("npm's names are indexed only from pages in their range and order, each name once", async () => {
  const t = setUp();
  /** `listed` is answered to the ranges it is in, as npm does, and `always` to every one. */
  const refreshWith = (listed: ReadonlyArray<string>, always: ReadonlyArray<string>) => {
    answerWith(({ searchParams }) => {
      const bound = (key: string) => printedText(Option.getOrThrow(Option.fromNullOr(searchParams.get(key))));
      return Response.json({ rows: [...listed.filter((id) => id >= bound("startkey") && id < bound("endkey")), ...always].map((id) => ({ id })) });
    });
    return t.action(internal.packageIndex.refresh, {});
  };
  await expect(refreshWith([], ["another-package"])).rejects.toThrow("keys outside its ordered range");
  await expect(refreshWith(["jive-connector-b", "jive-connector-a"], [])).rejects.toThrow("keys outside its ordered range");
  expect(await refreshWith(["jive-connector-a", "jive-connector-b"], [])).toBe(2);
  const insert = () => t.mutation(internal.packageIndex.insertNewNames, { names: ["jive-connector-a", "jive-connector-c", "another-package"], firstSeenAt: 1 });
  expect(await insert()).toBe(1);
  expect(await insert()).toBe(0);
  expect((await t.query(api.packageIndex.list, {})).map(({ name }) => name)).toEqual(["jive-connector-a", "jive-connector-b", "jive-connector-c"]);
  // npm lists no connectors, then fails on the last range walked: a walk that didn't finish removes nothing.
  answerWith(({ searchParams }) =>
    printedText(Option.getOrThrow(Option.fromNullOr(searchParams.get("startkey")))).startsWith("jive-agentic-workflow-")
      ? new Response("unavailable", { status: 503 })
      : Response.json({ rows: [] }),
  );
  await expect(t.action(internal.packageIndex.refresh, {})).rejects.toThrow("returned HTTP 503");
  expect((await t.query(api.packageIndex.list, {})).map(({ name }) => name)).toEqual(["jive-connector-a", "jive-connector-b", "jive-connector-c"]);
});

test("a workflow's metadata is replaced only by a newer reading", async () => {
  const t = setUp();
  const name = "jive-agentic-workflow-sample";
  await t.run(({ db }) => db.insert("publicPackageNames", { name, kind: "workflow", firstSeenAt: 1 }));
  const publish = (sampledAt: number, version: string) =>
    t.mutation(internal.workflowCatalogIndex.publish, { name, sampledAt, metadata: { status: "unavailable", version } });
  await publish(2, "2.0.0");
  for (const sampledAt of [1, 2]) await publish(sampledAt, "1.0.0");
  expect(await t.query(internal.workflowCatalogIndex.page, { after: "" })).toEqual([{ name, metadata: { status: "unavailable", version: "2.0.0" } }]);
  await publish(3, "3.0.0");
  expect(await t.query(internal.workflowCatalogIndex.page, { after: "" })).toEqual([{ name, metadata: { status: "unavailable", version: "3.0.0" } }]);
});

test("a removed post keeps neither its author, its words nor its package", async () => {
  const t = setUp();
  const authorId = await signedIn(t, "author");
  const postId = await t.run(({ db }) =>
    db.insert("feedbackPosts", { authorId, section: "workflows", title: "Title", body: "Body", packageName: "sample", createdAt: 1, visible: true, score: 3 }),
  );
  await t.mutation(api.feedback.deletePost, { sessionToken: "author", postId });
  expect(await t.run(({ db }) => db.query("feedbackPosts").collect())).toEqual([
    { _id: postId, _creationTime: expect.any(Number), section: "workflows", title: "", body: "", createdAt: 1, visible: false, score: 3 },
  ]);
});

test("a deploy stops at a registered organization whose managed server isn't recorded", async () => {
  await expect(setUp().action(internal.deploys.afterDeploy, { sourceCommitSha: "commit", environment: "latest" })).rejects.toThrow(
    "needs its existing managed deployment recorded before deploying",
  );
});

test("compute is granted only to a repository of the owner's organization", async () => {
  Object.assign(process.env, {
    CONNECTION_KEY: `1:${btoa("k".repeat(32))}`,
    DIGITALOCEAN_API_URL: "https://ocean.example/v2",
    DIGITALOCEAN_OAUTH_URL: "https://ocean.example/oauth",
  });
  answerWith(({ pathname }) =>
    pathname === "/oauth/token"
      ? Response.json({ access_token: "token", refresh_token: "refresh", expires_in: 3600, scope: digitalOceanOAuth.scopes.join(" ") })
      : Response.json({ account: { team: { uuid: "team", name: "Team" } } }),
  );
  const t = setUp();
  t.registerComponent("computeDigitalOcean", computeSchema, {
    "../compute/_generated/api.ts": () => import(`${COMPONENT}/_generated/api`),
    "../compute/connection.ts": () => import(`${COMPONENT}/connection`),
    "../compute/records.ts": () => import(`${COMPONENT}/records`),
  });
  const accountId = await signedIn(t, "owner");
  const ids = await t.run(async ({ db }) => {
    const organization = await db.insert("organizations", { name: "acme" });
    const elsewhere = await db.insert("organizations", { name: "elsewhere" });
    await db.insert("organizationMemberships", { organizationId: organization, accountId, role: "owner" });
    const repositoryOf = (organizationId: typeof organization, repositoryId: string) =>
      db.insert("codeRepositories", { organizationId, repositoryId, repositoryOwnerId: "1", owner: "someone", name: "site" });
    return { organization, own: await repositoryOf(organization, "1"), another: await repositoryOf(elsewhere, "2") };
  });
  const blob = JSON.stringify({
    code: "code",
    verifier: "v".repeat(43),
    redirectUri: "https://jive.convex.site/connectors/oauth/callback",
    inputs: { region: "atl1" },
  });
  const requested = [
    { provider: "compute", resourceType: "worker" },
    { provider: "compute", resourceType: "filesystem" },
  ];
  expect(await t.action(components.computeDigitalOcean.connection.connect, { organization: ids.organization, reach: ["*"], requested, blob })).toMatchObject({
    status: "connected",
  });
  const allow = (repository: typeof ids.own) =>
    t.action(api.computeWorkers.allow, {
      sessionToken: "owner",
      organizationName: "acme",
      holder: { repository },
      grants: [{ resourceType: "worker", instance: "pool", permission: "run" }],
    });
  expect(await allow(ids.another)).toEqual({ status: "refused", reason: "That repository isn't one of this organization's." });
  await t.run(({ db }) => db.delete(ids.another));
  expect(await allow(ids.another)).toEqual({ status: "refused", reason: "That repository isn't one of this organization's." });
  expect(await allow(ids.own)).toMatchObject({ status: "allowed" });
});
