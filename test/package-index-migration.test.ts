import { expect, test } from "bun:test";
import { convexTest } from "convex-test";
import type { GenericDatabaseWriter, GenericDataModel } from "convex/server";
import { internal } from "../convex/_generated/api";
import schema from "../convex/schema";

const modules = {
  "../convex/_generated/api.js": () => import("../convex/_generated/api.js"),
  "../convex/packageIndexMigration.ts": () => import("../convex/packageIndexMigration"),
};

test("the new index keeps the earliest observation and migrates only matching names", async () => {
  const t = convexTest(schema, modules);
  await t.run(async ({ db }) => {
    const previousIndex: GenericDatabaseWriter<GenericDataModel> = db;
    await previousIndex.insert("packageIndex", { name: "jive-abstract-connector-dns", kind: "resource-provider-abstract", firstSeenAt: 1 });
    await previousIndex.insert("packageIndex", { name: "jive-connector-dns-x", kind: "resource-provider", firstSeenAt: 2 });
    await previousIndex.insert("packageIndex", { name: "jive-resource-connector-dns-x", kind: "resource-provider", firstSeenAt: 3 });
    await previousIndex.insert("packageIndex", { name: "jive-agentic-skill-x", kind: "skill", firstSeenAt: 4 });
    await db.insert("publicPackageNames", { name: "jive-abstract-connector-dns", kind: "abstraction", firstSeenAt: 5 });
  });

  const { indexedNames, legacyDataExists, moveLegacyBatch } = internal.packageIndexMigration;
  expect(await t.mutation(moveLegacyBatch, {})).toBe(4);
  expect(await t.mutation(moveLegacyBatch, {})).toBe(0);
  expect(await t.query(legacyDataExists, {})).toBe(false);
  expect(await t.query(indexedNames, {})).toEqual([
    { name: "jive-abstract-connector-dns", kind: "abstraction", firstSeenAt: 1 },
    { name: "jive-connector-dns-x", kind: "connector", firstSeenAt: 2 },
  ]);
});
