import { isDeepStrictEqual } from "node:util";
import { convexToJson } from "convex/values";
import { CONVEX_MANAGEMENT_API_URL, createDeployKey, findProductionDeployment, findProject, teamOfToken } from "../convex/model/convexManagementApi";
import { source, withAdminRead, type Query, type Row } from "./inventory-socket";
import { requireValue, row } from "./physical-connector-cleanup";

const org = "jive-sh";
const target = "https://fiery-rat-314.convex.cloud";
const mount = "packageRegistryNpm";
const repo = "1338695680";
const holder = "repository:" + repo;
const proof = { resourceType: "package", instance: "jive-abstract-library", permission: "publish" } as const;
let stage = "team credential";
let httpStatus: number | undefined;
let responseKind: string | undefined;

async function rows(query: Query, table: string, component = mount): Promise<Row[]> {
  const result = await query("_system/cli/tableData", { table, order: "asc", paginationOpts: { cursor: null, numItems: 100 } }, component);
  requireValue(row(result) && result.isDone === true && Array.isArray(result.page) && result.page.every(row), "complete narrow read required");
  return result.page;
}

function exact(grant: Row, connection: string) {
  return grant.connection === connection && grant.holder === holder && grant.organization === undefined
    && grant.resourceType === proof.resourceType && grant.instance === proof.instance && grant.permission === proof.permission
    && grant.names === "resource" && grant.immutableId === undefined;
}

try {
  const token = process.env.CONVEX_TEAM_ACCESS_TOKEN?.trim();
  requireValue(token, "missing team credential");
  const api = { url: CONVEX_MANAGEMENT_API_URL, token };
  stage = "verified production destination";
  const orgs = await withAdminRead(source, token, query => rows(query, "organizations", ""));
  const owners = orgs.filter(row => row.name === org);
  requireValue(owners.length === 1 && row(owners[0]!.convexServer), "ownership record unavailable");
  const server = owners[0]!.convexServer;
  requireValue(server.hosting === "managed" && server.url === target && typeof server.team === "number" && server.team === await teamOfToken(api), "destination mismatch");
  const project = await findProject(api, { team: server.team, slug: org });
  requireValue(project?.slug === org, "project mismatch");
  const production = await findProductionDeployment(api, { project, url: target });
  requireValue(production?.deploymentUrl === target, "production mismatch");

  await withAdminRead(target, token, async query => {
    stage = "sole destination npm connection";
    const connections = await rows(query, "connections");
    const connection = connections[0];
    requireValue(connections.length === 1 && connection?.organization === org && connection.system === "npm" && connection.shared !== true
      && typeof connection._id === "string", "sole org npm connection required");
    const id = connection._id;
    stage = "package binding, reservation and provisioning claim";
    const bindings = (await rows(query, "packages")).filter(row => row.packageName === proof.instance);
    const reservations = (await rows(query, "packageReservations")).filter(row => row.packageName === proof.instance);
    const claims = (await rows(query, "provisioningClaims")).filter(row => row.packageName === proof.instance);
    requireValue(bindings.length <= 1 && reservations.length <= 1 && claims.length === 0
      && [...bindings, ...reservations].every(row => row.codeRepositoryId === repo), "conflicting package state");
    stage = "existing exact grant check";
    const before = await rows(query, "grants");
    const previous = before.filter(grant => grant.holder === holder);
    requireValue(previous.length <= 1 && previous.every(grant => exact(grant, id)), "different grants exist for this holder");
    if (previous.length === 0) {
      stage = "destination deploy key";
      const deployKey = await createDeployKey(api, { deployment: production, name: "npm-proof-grant-" + Date.now(), now: Date.now(), mayManageEnvironment: false });
      stage = "immediate holder grant recheck";
      requireValue((await rows(query, "grants")).every(grant => grant.holder !== holder), "holder grants changed");
      stage = "apply exact destination grant";
      const response = await fetch(target + "/api/function", {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(30_000),
        headers: { Authorization: "Convex " + deployKey, "Content-Type": "application/json", "Convex-Client": "npm-1.48.0" },
        body: JSON.stringify({
          path: "connection:allow", componentPath: mount, format: "convex_encoded_json",
          args: convexToJson({ connection: id, organization: org, holder, grants: [proof] }),
        }),
      });
      httpStatus = response.status;
      requireValue(response.ok, "grant API denied");
      const result: unknown = await response.json();
      if (!row(result)) responseKind = "unexpected envelope";
      else if (result.status === "success") responseKind = "success";
      else {
        const message = typeof result.errorMessage === "string" ? result.errorMessage : "";
        responseKind = [
          [/not.*permission|unauthori[sz]ed|permission denied/i, "authorization"],
          [/could not find|not found|unknown function/i, "function unavailable"],
          [/no permission.*on|no .* id|grant names|could be a/i, "permission or resource rejected"],
          [/ArgumentValidation|validator/i, "argument validation"],
          [/no connection|connection isn't|connection does not/i, "connection rejected"],
        ].find(([match]) => (match as RegExp).test(message))?.[1] as string | undefined ?? "execution refused";
      }
    }
    stage = "read back exact grant and untouched other holders";
    const after = await rows(query, "grants");
    const verified = after.filter(grant => grant.holder === holder);
    requireValue(verified.length === 1 && exact(verified[0]!, id), "exact grant not verified");
    requireValue(isDeepStrictEqual(before.filter(grant => grant.holder !== holder), after.filter(grant => grant.holder !== holder)), "other grants changed");
    console.log("NPM_PROOF_GRANT=" + JSON.stringify({
      destination: target, organization: org, repositoryId: repo, holder, grant: proof,
      previousGrantCount: previous.length, verifiedGrantCount: verified.length,
      bindingCount: bindings.length, reservationCount: reservations.length, claimCount: claims.length,
      write: previous.length === 0 ? "created" : "none", otherGrantsUnchanged: true,
    }));
  });
} catch {
  console.error("NPM_PROOF_GRANT_STOP=" + JSON.stringify({ stage, httpStatus, responseKind }));
  process.exitCode = 1;
}
