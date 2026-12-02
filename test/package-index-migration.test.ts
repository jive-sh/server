import { expect, test } from "bun:test";
import { convexTest } from "convex-test";
import type { GenericDatabaseWriter, GenericDataModel } from "convex/server";
import { internal } from "../convex/_generated/api";
import schema from "../convex/schema";

const modules = {
  "../convex/_generated/api.js": () => import("../convex/_generated/api.js"),
  "../convex/packageIndexMigration.ts": () => import("../convex/packageIndexMigration"),
};
const oldTables = ["workflowCatalog", "workflowCatalogPages", "connectorCategories"] as const;

test("production hook limits the migration key and table deletion to the retired catalogs, revokes it and reports only the index", async () => {
  const t = convexTest(schema, modules);
  await t.run(async ({ db }) => {
    const legacyDb: GenericDatabaseWriter<GenericDataModel> = db;
    for (const table of oldTables) await legacyDb.insert(table, { legacy: true });
    await db.insert("packageIndex", { name: "synthetic", kind: "workflow", firstSeenAt: 42 });
  });
  const origin = process.env.CONVEX_CLOUD_URL;
  const token = process.env.CONVEX_TEAM_ACCESS_TOKEN;
  const original = globalThis.fetch;
  process.env.CONVEX_CLOUD_URL = "https://adventurous-viper-740.convex.cloud";
  process.env.CONVEX_TEAM_ACCESS_TOKEN = "fixture";
  let keyName: string;
  let requests = 0;
  globalThis.fetch = Object.assign(async (input: URL | string, init?: RequestInit) => {
    const url = new URL(input);
    const payload = JSON.parse(String(init?.body));
    requests++;
    if (url.pathname.endsWith("/create_deploy_key")) {
      expect(payload.allowedActions).toEqual(["deployment:data:write"]);
      keyName = payload.name;
      return Response.json({ deployKey: "prod:adventurous-viper-740|fixture" });
    }
    if (url.pathname === "/api/delete_tables") {
      expect(payload).toEqual({ tableNames: [...oldTables], componentId: null });
      expect(new Headers(init?.headers).get("Authorization")).toBe("Convex prod:adventurous-viper-740|fixture");
      return Response.json({});
    }
    expect(url.pathname.endsWith("/delete_deploy_key")).toBe(true);
    expect(payload).toEqual({ id: keyName! });
    return Response.json({});
  }, { preconnect: original.preconnect }) as typeof fetch;
  try {
    expect(await t.action(internal.packageIndexMigration.afterDeploy, { sourceCommitSha: "fixture", environment: "latest" })).toEqual({
      migration: "removed the three retired catalog tables", names: [{ name: "synthetic", kind: "workflow", firstSeenAt: 42 }],
    });
    expect(requests).toBe(3);
  } finally {
    if (origin === undefined) delete process.env.CONVEX_CLOUD_URL;
    else process.env.CONVEX_CLOUD_URL = origin;
    if (token === undefined) delete process.env.CONVEX_TEAM_ACCESS_TOKEN;
    else process.env.CONVEX_TEAM_ACCESS_TOKEN = token;
    globalThis.fetch = original;
  }
});
