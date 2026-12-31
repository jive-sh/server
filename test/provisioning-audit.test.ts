import { expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { internal } from "../convex/_generated/api";
import { RESOURCE_KINDS } from "../convex/model/resourceKinds";
import schema from "../convex/schema";
import { Array as Arr, Option } from "effect";

const modules = {
  "../convex/_generated/api.js": () => import("../convex/_generated/api.js"),
  "../convex/afterDeploy.ts": () => import("../convex/afterDeploy"),
  "../convex/billing.ts": () => import("../convex/billing"),
  "../convex/organizations.ts": () => import("../convex/organizations"),
  "../convex/provisioningAudit.ts": () => import("../convex/provisioningAudit"),
};

const deploy = { sourceCommitSha: "fixture", environment: "latest" };
const installed = RESOURCE_KINDS.flatMap(({ kind, implementations }) => implementations.map(({ packageName }) => ({ kind, implementation: packageName })));

async function fixture(rows: ReadonlyArray<{ kind: string; implementation: string }>) {
  const t = convexTest(schema, modules);
  await t.run(async ({ db }) => {
    for (const [index, row] of rows.entries()) {
      const organizationId = await db.insert("organizations", { name: "fixture-" + index });
      await db.insert("resourceImplementations", { organizationId, ...row });
    }
  });
  return t;
}

test("the deploy hook audits provisioning and syncs usage limits without accessing account keys", async () => {
  const t = await fixture(installed);
  expect(await t.action(internal.afterDeploy.run, deploy)).toEqual({
    checkedProvisioningRows: installed.length,
    invalidProvisioningRows: 0,
    usageLimitsSynced: 0,
    usageLimitsFailed: 0,
    backfilledOrgUuids: installed.length,
    dnsReconcileScheduled: false,
  });
});

test("the deploy audit counts and names all stray rows across pages without changing them", async () => {
  const npm = Option.getOrThrow(Arr.findFirst(installed, ({ kind }) => kind === "connector-package-registry"));
  const convex = Option.getOrThrow(Arr.findFirst(installed, ({ kind }) => kind === "convex-deployment"));
  const wrongKind = { kind: convex.kind, implementation: npm.implementation };
  const unknownPackage = { kind: npm.kind, implementation: "fixture-uninstalled" };
  const rows = [
    wrongKind,
    ...Array.from({ length: 128 }, () => convex),
    unknownPackage,
    { kind: "fixture-unknown-kind", implementation: convex.implementation },
    unknownPackage,
  ];
  const t = await fixture(rows);
  const stored = () => t.run(({ db }) => db.query("resourceImplementations").withIndex("by_creation_time").take(256));
  const before = await stored();
  await expect(t.action(internal.provisioningAudit.afterDeploy, deploy)).rejects.toThrow(
    [
      "4 of " + rows.length + " provisioning rows refer to implementations unavailable for their kind.",
      '"fixture-uninstalled" for kind "' + npm.kind + '" (count 2)',
      '"' + convex.implementation + '" for kind "fixture-unknown-kind" (count 1)',
      '"' + npm.implementation + '" for kind "' + convex.kind + '" (count 1)',
    ].join("\n"),
  );
  expect(await stored()).toEqual(before);
});
