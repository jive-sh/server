import { expect, mock, test } from "bun:test";
import { convexTest } from "convex-test";
import { ConvexError } from "convex/values";
import { api, internal } from "../convex/_generated/api";
import { NOT_SIGNED_IN } from "../convex/model/sessions";
import { sha256Hex } from "../convex/model/tokens";
import schema from "../convex/schema";

const modules = {
  "../convex/_generated/api.js": () => import("../convex/_generated/api.js"),
  "../convex/workflows.ts": () => import("../convex/workflows"),
};
const token = "catalog-fixture";
const date = "2026-12-01T10:00:00.000Z";

async function fixture() {
  const t = convexTest(schema, modules);
  await t.run(async ({ db }) => {
    const accountId = await db.insert("accounts", { username: "viewer", webAuthnUserId: "viewer", createdAt: Date.now() });
    await db.insert("sessions", { accountId, tokenHash: await sha256Hex(token), origin: "browser", createdAt: Date.now(), expiresAt: Date.now() + 60_000 });
    await db.insert("organizations", { name: "jive-team" });
  });
  return {
    t,
    refresh: () => t.action(internal.workflows.refresh, {}),
    list: () => t.query(api.workflows.list, { sessionToken: token }),
  };
}

function packument(name: string, latest: Record<string, unknown> = {}) {
  return {
    "dist-tags": { latest: "2.0.0", next: "3.0.0" },
    time: { "2.0.0": date, "3.0.0": "2026-12-01T20:00:00.000Z" },
    versions: {
      "2.0.0": { name, version: "2.0.0", exports: { "./workflows": "./index.js" }, ...latest },
      "3.0.0": { name, version: "3.0.0", exports: { "./workflows": "./index.js" } },
    },
  };
}

function fakeNpm(names: string[], metadata: Record<string, unknown>, options: { failRange?: string; deleteAnchor?: string } = {}) {
  const starts: string[] = [];
  const lookups: string[] = [];
  const get = async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.hostname === "replicate.npmjs.com") {
      expect(url.pathname).toBe("/registry/_all_docs");
      expect(new Headers(init?.headers).get("npm-replication-opt-in")).toBe("true");
      expect(url.searchParams.get("inclusive_end")).toBe("false");
      expect(url.searchParams.has("skip")).toBe(false);
      const start = JSON.parse(url.searchParams.get("startkey")!);
      const end = JSON.parse(url.searchParams.get("endkey")!);
      starts.push(start);
      if (start === options.failRange) return new Response(null, { status: 503 });
      // Always serve short pages to catch walkers that stop at the first short response.
      return Response.json({ rows: names.filter((name) =>
        name >= start && name < end && !(name === start && start === options.deleteAnchor))
        .sort().slice(0, 2).map((id) => ({ id })) });
    }
    expect(url.hostname).toBe("registry.npmjs.org");
    const name = decodeURIComponent(url.pathname.slice(1));
    lookups.push(name);
    const value = metadata[name];
    return typeof value === "number" ? new Response(null, { status: value }) : Response.json(value ?? packument(name));
  };
  const original = globalThis.fetch;
  const mocked = Object.assign(mock(get), { preconnect: original.preconnect });
  globalThis.fetch = mocked;
  return { mock: mocked, starts, lookups, restore: () => { globalThis.fetch = original; } };
}

test("walks all unscoped and Jive scope pages, filters on the latest workflows export and returns safe text and links", async () => {
  const { list, refresh } = await fixture();
  const scoped = "@jive-team/agentic-workflow-collection";
  const alpha = "jive-agentic-workflow-alpha";
  const workforce = "jive-agentic-workflow-force";
  const skills = "jive-agentic-workflow-skills";
  const zeta = "jive-agentic-workflow-zeta";
  const npm = fakeNpm(
    ["@unregistered/agentic-workflow-one", "jive-agentic-workflow-", "not-a-workflow", alpha, workforce, skills, zeta, scoped],
    {
      [alpha]: packument(alpha, {
        description: "<b>plain text</b>\n" + "x".repeat(600),
        repository: { url: "git+https://github.com/jive-sh/catalog.git" },
      }),
      [zeta]: packument(zeta, { repository: { url: "https://github.com@evil.example/jive-sh/catalog" } }),
      [skills]: packument(skills, { exports: { "./skills": "./index.js" } }),
      [workforce]: packument(workforce, { exports: { "./workforce": "./index.js" } }),
      [scoped]: packument(scoped, { repository: "http://github.com/jive-sh/insecure" }),
    },
    { deleteAnchor: alpha },
  );
  try {
    expect(await list()).toEqual({ collectedAt: null, workflows: [] });
    expect(npm.mock.mock.calls.length).toBe(0);
    expect(await refresh()).toMatchObject({ status: "collected", collectedAt: expect.any(Number), soleWorkflow: null });
    expect(npm.starts).toContain(alpha);
    expect(npm.starts).toContain(scoped);
    expect(npm.lookups.sort()).toEqual([scoped, alpha, workforce, skills, zeta].sort());
    const previous = npm.mock.mock.calls.length;
    const { collectedAt, workflows } = await list();
    expect(typeof collectedAt).toBe("number");
    expect(npm.mock.mock.calls.length).toBe(previous);
    expect(workflows.map(({ name }) => name)).toEqual([scoped, alpha, zeta]);
    expect(workflows.find(({ name }) => name === alpha)).toEqual({
      name: alpha, description: "<b>plain text</b> " + "x".repeat(482), version: "2.0.0",
      publishedAt: Date.parse(date), repositoryUrl: "https://github.com/jive-sh/catalog",
      npmUrl: "https://www.npmjs.com/package/jive-agentic-workflow-alpha",
    });
    expect(workflows.find(({ name }) => name === scoped)?.npmUrl).toBe("https://www.npmjs.com/package/%40jive-team/agentic-workflow-collection");
    expect(workflows.filter(({ name }) => name !== alpha).every(({ repositoryUrl }) => repositoryUrl === null)).toBe(true);
  } finally { npm.restore(); }
});

test("the unscoped range requires the workflow kind in the package name", async () => {
  const { list, refresh } = await fixture();
  const current = "jive-agentic-workflow-x";
  const missingKind = "jive-agentic-example";
  const npm = fakeNpm([missingKind, current], {});
  try {
    expect(await refresh()).toMatchObject({ status: "collected", soleWorkflow: current });
    expect(npm.starts[0]).toBe("jive-agentic-workflow-");
    expect(npm.lookups).toEqual([current]);
    expect((await list()).workflows.map(({ name }) => name)).toEqual([current]);
  } finally { npm.restore(); }
});

test("removes a deprecated, unpublished, private, or missing latest package on the next successful collection", async () => {
  const { list, refresh } = await fixture();
  const gone = "jive-agentic-workflow-gone";
  const deprecated = "jive-agentic-workflow-retired";
  const unpublished = "jive-agentic-workflow-unpublished";
  const priv = "jive-agentic-workflow-private";
  const packageNames = [gone, deprecated, unpublished, priv];
  const metadata: Record<string, unknown> = {};
  const npm = fakeNpm(packageNames, metadata);
  try {
    await refresh();
    expect((await list()).workflows).toHaveLength(4);
    metadata[gone] = 404;
    metadata[deprecated] = packument(deprecated, { deprecated: "Use another package" });
    metadata[unpublished] = { time: { unpublished: {} } };
    metadata[priv] = packument(priv, { private: true });
    expect(await refresh()).toMatchObject({ status: "collected", soleWorkflow: null });
    expect((await list()).workflows).toEqual([]);
  } finally { npm.restore(); }
});

test("a failed collection keeps the last successful list and time, even after staging new packages", async () => {
  const { t, list, refresh } = await fixture();
  const original = "jive-agentic-workflow-alpha";
  const replacement = "jive-agentic-workflow-replacement";
  const names = [original];
  const options: { failRange?: string } = {};
  const npm = fakeNpm(names, {}, options);
  try {
    expect(await refresh()).toMatchObject({ status: "collected", soleWorkflow: original });
    const before = await list();
    names.splice(0, 1, replacement);
    options.failRange = "@jive-team/agentic-workflow-";
    expect(await refresh()).toMatchObject({ status: "failed", reason: expect.stringContaining("503") });
    expect(npm.lookups).toContain(replacement);
    expect(await list()).toEqual(before);
    const state = await t.run(({ db }) => db.query("workflowCatalog").unique());
    expect(state?.lastError).toEqual({ at: expect.any(Number), reason: expect.stringContaining("503") });
  } finally { npm.restore(); }
});

test("a signed-out request is refused", async () => {
  const { t } = await fixture();
  const failure = await t.query(api.workflows.list, { sessionToken: "unknown" }).catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(ConvexError);
  expect((failure as ConvexError<string>).data).toBe(NOT_SIGNED_IN);
});
