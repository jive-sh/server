import { expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { api } from "../convex/_generated/api";
import { publishWorkflowMetadata, refreshWorkflowCatalog, workflowCatalogPage } from "../convex/model/workflowCatalogReferences";
import schema from "../convex/schema";
import { Option } from "effect";
import { emptyResponse, withNulls } from "./support/calls";

const modules = {
  "../convex/_generated/api.js": () => import("../convex/_generated/api.js"),
  "../convex/http.ts": () => import("../convex/http"),
  "../convex/packageIndex.ts": () => import("../convex/packageIndex"),
  "../convex/workflowCatalogIndex.ts": () => import("../convex/workflowCatalogIndex"),
  "../convex/workflowCatalogSync.ts": () => import("../convex/workflowCatalogSync"),
};

const published = [
  { name: "jive-abstract-sample", kind: "abstraction", firstSeenAt: 1796178841000 },
  { name: "jive-agentic-workflow-sample", kind: "workflow", firstSeenAt: 1796178842000 },
  { name: "jive-connector-sample", kind: "connector", firstSeenAt: 1796178843000 },
  { name: "jive-resource-provider-observability", kind: "resource-provider", firstSeenAt: 1796178844000 },
] as const;
const packages = published.map((entry) => ({ ...entry, npmUrl: "https://www.npmjs.com/package/" + entry.name }));

async function fixture() {
  const t = convexTest(schema, modules);
  await t.run(async ({ db }) => {
    for (const item of [...published].reverse()) await db.insert("publicPackageNames", item);
  });
  return t;
}

test("the signed-out Convex query lists only indexed public fields, with an optional kind", async () => {
  const t = await fixture();
  expect(await t.query(api.packageIndex.list, {})).toEqual(packages);
  for (const { kind } of packages) {
    expect(await t.query(api.packageIndex.list, { kind })).toEqual(packages.filter((entry) => entry.kind === kind));
  }
});

test("an anonymous HTTP GET returns exactly the same JSON array and accepts the same kind", async () => {
  const t = await fixture();
  const response = await t.fetch("/package-index");
  expect(response.status).toBe(200);
  expect(Option.getOrThrow(Option.fromNullOr(response.headers.get("content-type")))).toContain("application/json");
  expect(Option.fromNullOr(response.headers.get("access-control-allow-origin"))).toEqual(Option.some("*"));
  expect(await response.json()).toEqual(packages);

  const filtered = await t.fetch("/package-index?kind=workflow");
  expect(filtered.status).toBe(200);
  expect(await filtered.json()).toEqual(await t.query(api.packageIndex.list, { kind: "workflow" }));
  const providers = await t.fetch("/package-index?kind=resource-provider");
  expect(providers.status).toBe(200);
  expect(await providers.json()).toEqual(await t.query(api.packageIndex.list, { kind: "resource-provider" }));
  const invalid = await t.fetch("/package-index?kind=unknown");
  expect(invalid.status).toBe(400);
  expect(await invalid.json()).toEqual({ error: "kind must be abstraction, connector, resource-provider, or workflow." });
  expect((await t.fetch("/package-index?kind=workflow&kind=connector")).status).toBe(400);
});

test("a package that npm no longer serves remains indexed but is unavailable for installation", async () => {
  const t = await fixture();
  const name = "jive-agentic-workflow-sample";
  await t.mutation(publishWorkflowMetadata, {
    name,
    sampledAt: 1,
    metadata: { status: "ready", version: "1.0.0", workflows: [{ name: "sample", resources: [] }] },
  });
  const realFetch = globalThis.fetch;
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request) => {
      expect(String(input)).toBe("https://registry.npmjs.org/" + name + "/latest");
      return emptyResponse(404);
    },
    { preconnect: realFetch.preconnect },
  );
  try {
    await t.action(refreshWorkflowCatalog, {});
    expect<unknown>(await t.query(workflowCatalogPage, { after: "" })).toEqual([
      { name, metadata: { status: "unavailable", ...withNulls({ version: Option.none() }) } },
    ]);
    expect(await t.query(api.packageIndex.list, { kind: "workflow" })).toEqual(packages.filter(({ kind }) => kind === "workflow"));
  } finally {
    globalThis.fetch = realFetch;
  }
});
