import { expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { internal } from "../convex/_generated/api";
import schema from "../convex/schema";

const modules = {
  "../convex/_generated/api.js": () => import("../convex/_generated/api.js"),
  "../convex/provision.ts": () => import("../convex/provision"),
  "../convex/resourceImplementationMigration.ts": () => import("../convex/resourceImplementationMigration"),
};

test("provisioning accepts stored names through the connector name migration", async () => {
  const t = convexTest(schema, modules);
  const npmKind = "connector-package-registry";
  const convexKind = "convex-deployment";
  const unknownKind = "unconfigured-kind";
  const previousNpm = "jive-resource-connector-package-registry-npm";
  const previousConvex = "jive-resource-convex-deployment-organization";
  const currentNpm = "jive-connector-package-registry-npm";
  const currentConvex = "jive-connector-backend-host-convex";
  const organizationId = await t.run(async ({ db }) => {
    const organizationId = await db.insert("organizations", { name: "migration-example" });
    await db.insert("resourceImplementations", { organizationId, kind: npmKind, implementation: previousNpm });
    await db.insert("resourceImplementations", { organizationId, kind: convexKind, implementation: previousConvex });
    await db.insert("resourceImplementations", { organizationId, kind: unknownKind, implementation: previousNpm });
    return organizationId;
  });

  const configured = (kind: string) => t.query(internal.provision.configuredImplementation, { organizationId, kind });
  expect((await configured(npmKind)).implementation).toBe(currentNpm);
  expect((await configured(convexKind)).implementation).toBe(currentConvex);
  expect((await configured(unknownKind)).implementation).toBe(previousNpm);

  const args = { sourceCommitSha: "fixture", environment: "latest" };
  expect(await t.action(internal.resourceImplementationMigration.afterDeploy, args)).toEqual({ renamed: 2 });
  const rows = await t.run(({ db }) => db.query("resourceImplementations").collect());
  expect(rows.map(({ implementation }) => implementation)).toEqual([currentNpm, currentConvex, previousNpm]);
  expect(await t.action(internal.resourceImplementationMigration.afterDeploy, args)).toEqual({ renamed: 0 });
});
