import { convexToJson } from "convex/values";
import { isDeepStrictEqual } from "node:util";
import { CONVEX_MANAGEMENT_API_URL, findProductionDeployment, findProject, teamOfToken } from "../convex/model/convexManagementApi";
import manifest from "./exact-npm-grants.json";
import { source, withAdminRead, type Query, type Row } from "./inventory-socket";
import { requireValue, row } from "./physical-connector-cleanup";

const org = "jive-sh";
const ownerId = "214628231";
const destination = "https://fiery-rat-314.convex.cloud";
const mount = "packageRegistryNpm";
const proofRepo = "jive-sh/jive-abstract-library";
const proofRun = 47249306914;
const proofSha = "0f192d9303a907d20e59c4900ae4587e44b2c62a";
const proofPackage = "jive-abstract-library";
const proofVersion = "0.17.1";
const workflow = ".github/workflows/pipeline.yml";
const environment = "latest";
type Caller = (typeof manifest)[number];
type Finding = { repo: string; package: string; published?: string; state: string; bound: boolean; reserved: boolean };

function githubHeaders() {
  const token = process.env.GH_TOKEN?.trim();
  return { Accept: "application/vnd.github+json", ...(token ? { Authorization: "Bearer " + token } : {}) };
}
async function getJson(url: URL, headers?: Record<string, string>): Promise<unknown> {
  const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(15_000), headers });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error("metadata HTTP " + response.status);
  }
  return response.json();
}
async function github(path: string) {
  const url = new URL(path, "https://api.github.com");
  try { return await getJson(url, githubHeaders()); }
  catch (error) {
    if (!(error instanceof Error) || !["metadata HTTP 401", "metadata HTTP 403", "metadata HTTP 404"].includes(error.message)) throw error;
    return getJson(url, { Accept: "application/vnd.github+json" });
  }
}
function registry(name: string, version: string) {
  return getJson(new URL("/" + encodeURIComponent(name) + "/" + version, "https://registry.npmjs.org"));
}

function checkManifest(callers: Caller[]) {
  const packageNames = new Set<string>();
  const repos = new Set<string>();
  for (const entry of callers) {
    requireValue(/^jive-sh\/[a-z0-9-]+$/.test(entry.repo) && /^\d+$/.test(entry.repoId) && entry.ownerId === ownerId, "invalid manifest identity");
    requireValue(entry.workflow === workflow && entry.release_environment === environment && entry.holder === "repository:" + entry.repoId
      && entry.resourceType === "package" && entry.permission === "publish", "invalid manifest permission");
    requireValue(!repos.has(entry.repoId) && entry.packages.length === 1, "expected one reviewed package per repository");
    repos.add(entry.repoId);
    for (const name of entry.packages) {
      requireValue(/^(?:@jive-sh\/)?[a-z0-9][a-z0-9._-]*$/.test(name) && !packageNames.has(name), "invalid or duplicate package");
      packageNames.add(name);
    }
  }
}
async function proof() {
  const [run, published] = await Promise.all([
    github("/repos/" + proofRepo + "/actions/runs/" + proofRun).catch(() => null),
    registry(proofPackage, proofVersion).catch(() => null),
  ]);
  const runMatches = row(run) && run.id === proofRun && run.head_sha === proofSha && run.head_branch === "main"
    && run.path === workflow && run.status === "completed" && run.conclusion === "success";
  const registryMatches = row(published) && published.name === proofPackage && published.version === proofVersion
    && row(published.dist) && typeof published.dist.integrity === "string";
  return { runMatches, registryMatches };
}

async function listing(query: Query, table: string, componentPath: string) {
  const out: Row[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < 100; page++) {
    const result = await query("_system/cli/tableData", { table, order: "asc", paginationOpts: { cursor, numItems: 100 } }, componentPath);
    requireValue(row(result) && Array.isArray(result.page) && result.page.every(row), "incomplete destination table read");
    out.push(...result.page);
    if (result.isDone === true) return out;
    requireValue(typeof result.continueCursor === "string" && result.continueCursor !== cursor, "invalid destination table cursor");
    cursor = result.continueCursor;
  }
  throw new Error("destination table limit");
}

function isExact(grant: Row, connection: string, caller: Caller, name: string) {
  return grant.connection === connection && grant.holder === caller.holder && grant.organization === undefined
    && grant.resourceType === "package" && grant.permission === "publish" && grant.names === "resource"
    && grant.instance === name && grant.immutableId === undefined;
}
function compatibleOwner(entry: Row, caller: Caller) {
  return entry.codeRepositoryId === caller.repoId;
}

async function findConflict(query: Query, connection: string, caller: Caller, name: string) {
  const bindings = (await listing(query, "packages", mount)).filter(entry => entry.packageName === name);
  const reservations = (await listing(query, "packageReservations", mount)).filter(entry => entry.packageName === name);
  const claims = (await listing(query, "provisioningClaims", mount)).filter(entry => entry.packageName === name);
  const grants = await listing(query, "grants", mount);
  const held = grants.filter(grant => grant.holder === caller.holder);
  const exact = held.filter(grant => isExact(grant, connection, caller, name));
  const finding = { repo: caller.repo, package: name, bound: bindings.length > 0, reserved: reservations.length > 0 };
  if (bindings.length > 1 || !bindings.every(entry => compatibleOwner(entry, caller))) return { ...finding, state: "conflicting-binding" };
  if (reservations.length > 1 || !reservations.every(entry => compatibleOwner(entry, caller))) return { ...finding, state: "conflicting-reservation" };
  if (claims.length > 0) return { ...finding, state: "provisioning-in-progress" };
  if (held.length > 1 || held.length !== exact.length) return { ...finding, state: "unrelated-or-conflicting-holder-grant" };
  if (grants.some(grant => grant.holder !== caller.holder && grant.connection === connection && grant.resourceType === "package"
    && grant.permission === "publish" && grant.instance === name)) return { ...finding, state: "conflicting-package-grant" };
  return { ...finding, state: exact.length ? "already-exact" : "ready" };
}

async function verifyCaller(caller: Caller): Promise<{ ok: boolean; problem?: string }> {
  try {
    const repo = await github("/repos/" + caller.repo);
    if (!row(repo) || String(repo.id) !== caller.repoId || repo.full_name !== caller.repo || repo.default_branch !== "main"
      || repo.archived !== false || !row(repo.owner) || String(repo.owner.id) !== caller.ownerId || repo.owner.login !== org) {
      return { ok: false, problem: "repository-identity-mismatch" };
    }
    const entry = await github("/repos/" + caller.repo + "/actions/workflows/pipeline.yml");
    if (!row(entry) || entry.path !== workflow || entry.state !== "active") return { ok: false, problem: "pipeline-workflow-mismatch" };
    const latest = await github("/repos/" + caller.repo + "/environments/" + environment);
    if (!row(latest) || latest.name !== environment) return { ok: false, problem: "release-environment-mismatch" };
    return { ok: true };
  } catch {
    return { ok: false, problem: "github-metadata-unavailable" };
  }
}

async function writeGrant(token: string, connection: string, caller: Caller, name: string) {
  const response = await fetch(destination + "/api/function", {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(30_000),
    headers: { Authorization: "Convex " + token, "Content-Type": "application/json", "Convex-Client": "npm-1.48.0" },
    body: JSON.stringify({
      path: "connection:allow", componentPath: mount, format: "convex_encoded_json",
      args: convexToJson({ connection, organization: org, holder: caller.holder, grants: [{ resourceType: "package", instance: name, permission: "publish" }] }),
    }),
  });
  await response.body?.cancel();
  requireValue(response.ok, "grant HTTP " + response.status);
}

let stage = "invocation";
try {
  const apply = process.argv[2] === "--apply";
  requireValue(process.argv[2] === "--verify" || apply, "invoke with --verify or --apply");
  checkManifest(manifest);
  if (apply) requireValue(process.env.JIVE_ENABLE_EXACT_NPM_GRANTS === "1", "production writes disabled");
  stage = "publish proof";
  const liveProof = await proof();
  if (apply) requireValue(liveProof.runMatches && liveProof.registryMatches, "signed org publish proof is incomplete");
  stage = "destination pin";
  const token = process.env.CONVEX_TEAM_ACCESS_TOKEN?.trim();
  requireValue(token, "hosted admin credential missing");
  const api = { url: CONVEX_MANAGEMENT_API_URL, token };
  const owners = await withAdminRead(source, token, query => listing(query, "organizations", ""));
  const matches = owners.filter(entry => entry.name === org);
  const target = matches[0]?.convexServer;
  requireValue(matches.length === 1 && row(target) && target.hosting === "managed" && target.url === destination
    && typeof target.team === "number" && target.team === await teamOfToken(api), "main destination pin does not match");
  const project = await findProject(api, { team: target.team, slug: org });
  requireValue(project?.slug === org && (await findProductionDeployment(api, { project, url: destination }))?.deploymentUrl === destination, "managed production pin does not match");
  stage = "read-only caller inventory";
  const ownership = new Map<string, { ok: boolean; problem?: string }>();
  for (let offset = 0; offset < manifest.length; offset += 6) {
    await Promise.all(manifest.slice(offset, offset + 6).map(async caller => ownership.set(caller.repo, await verifyCaller(caller))));
  }
  await withAdminRead(destination, token, async query => {
    const connections = await listing(query, "connections", mount);
    const only = connections[0];
    requireValue(connections.length === 1 && only?.organization === org && only.system === "npm" && only.shared !== true
      && typeof only._id === "string", "sole destination npm connection missing");
    const connectionId = only._id;
    const findings: Finding[] = [];
    for (const caller of manifest) for (const name of caller.packages) {
      const checked = ownership.get(caller.repo);
      const found = await findConflict(query, connectionId, caller, name);
      const published = await registry(name, "latest").catch(() => null);
      const version = row(published) && published.name === name && typeof published.version === "string"
        && /^\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9.-]+)?$/.test(published.version) && row(published.dist) && typeof published.dist.integrity === "string"
        ? published.version : undefined;
      findings.push({
        ...found, published: version,
        state: !checked?.ok ? (checked?.problem ?? "github-metadata-unavailable") : version === undefined ? "package-publication-unverified" : found.state,
      });
    }
    console.log("EXACT_NPM_PREFLIGHT=" + JSON.stringify({
      destination, connectionCount: connections.length, ownerId, pipeline: "pipeline.yml", environment,
      writesEnabled: apply, proof: { run: proofRun, ...liveProof }, findings,
    }));
    if (!apply) return;
    stage = "apply complete reviewed set";
    requireValue(findings.every(finding => ["ready", "already-exact"].includes(finding.state)), "preflight has blocking findings");
    for (const finding of findings.filter(finding => finding.state === "ready")) {
      const caller = manifest.find(row => row.repo === finding.repo)!;
      const current = await findConflict(query, connectionId, caller, finding.package);
      if (current.state === "already-exact") continue;
      requireValue(current.state === "ready", "grant or binding drifted before write");
      const before = await listing(query, "grants", mount);
      requireValue(before.every(grant => grant.holder !== caller.holder), "holder is no longer empty");
      await writeGrant(token, connectionId, caller, finding.package);
      const after = await listing(query, "grants", mount);
      const exact = after.filter(grant => grant.holder === caller.holder);
      requireValue(exact.length === 1 && isExact(exact[0]!, connectionId, caller, finding.package)
        && isDeepStrictEqual(before, after.filter(grant => grant.holder !== caller.holder)), "grant readback or unrelated row preservation failed");
      console.log("EXACT_NPM_CREATED=" + JSON.stringify({ repo: caller.repo, repositoryId: caller.repoId, package: finding.package }));
    }
  });
} catch {
  console.error("EXACT_NPM_STOP=" + stage);
  process.exitCode = 1;
}
