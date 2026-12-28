import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import accountKeysSchema from "../convex/components/accountKeys/schema";
import schema from "../convex/schema";

const ROOT = resolve(import.meta.dir, "..");
const CONVEX = join(ROOT, "convex");

function walkTsFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "_generated" || entry.name === "node_modules") continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkTsFiles(full));
    } else if (entry.name.endsWith(".ts")) {
      results.push(full);
    }
  }
  return results;
}

describe("central server has no CI pipeline auth, NPM_TOKEN issuance, or deploy provisioning", () => {
  test("all purged CI pipeline auth and provisioning files are absent", () => {
    const purgedPaths = [
      "convex/auth.config.ts",
      "convex/connectorCredentials.ts",
      "convex/pipelineSessions.ts",
      "convex/provision.ts",
      "convex/packages.ts",
      "convex/npmSessions.ts",
      "convex/organizationBuildPlan.ts",
      "convex/provisioningAudit.ts",
      "convex/deploys.ts",
      "convex/components/accountKeys/npmConnection.ts",
      "scripts/connect-npm",
    ];
    for (const rel of purgedPaths) {
      expect(existsSync(join(ROOT, rel))).toBe(false);
    }
  });

  test("schemas do not define pipelineSessions, connectionRequests, resourceImplementations, or npmConnections", () => {
    const mainTables = Object.keys(schema.tables);
    expect(mainTables).not.toContain("pipelineSessions");
    expect(mainTables).not.toContain("connectionRequests");
    expect(mainTables).not.toContain("resourceImplementations");

    const accountKeysTables = Object.keys(accountKeysSchema.tables);
    expect(accountKeysTables).not.toContain("npmConnections");
  });

  test("no file under convex/ references GitHub Actions OIDC identity, pipelineSessions, connectorCredentials, or deploy provisioning", () => {
    const forbidden = [
      /\bgetUserIdentity\b/,
      /\bpipelineSessions\b/,
      /\bconnectorCredentials\b/,
      /\bnpmSessions\b/,
      /\borganizationBuildPlan\b/,
      /\bprovisioningAudit\b/,
      /\bresourceImplementations\b/,
      /\bconnectionRequests\b/,
      /\bnpmConnections\b/,
      /\bnpmConnection\b/,
      /\bGITHUB_ACTIONS_JWKS\b/,
    ];
    const violations: string[] = [];
    for (const file of walkTsFiles(CONVEX)) {
      const content = readFileSync(file, "utf8");
      const rel = relative(ROOT, file);
      for (const pattern of forbidden) {
        if (pattern.test(content)) {
          violations.push(`${rel} matches ${pattern.source}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });
});
