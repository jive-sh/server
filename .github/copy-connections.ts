import { convexToJson, jsonToConvex, type Value } from "convex/values";
import { Effect, Redacted } from "effect";
import { open as openConnector } from "jive-abstract-connector";
import { isDeepStrictEqual } from "node:util";
import { CONVEX_MANAGEMENT_API_URL, createDeployKey, findProductionDeployment, findProject, teamOfToken } from "../convex/model/convexManagementApi";
import { open as openLegacy, parseConnectionKey } from "../convex/model/sealing";
import { ConvexCli } from "../scripts/move-connections/convexCli";
import { Secrets } from "../scripts/move-connections/secrets";
import { census, source, withAdminRead, type Query, type Row } from "./inventory-socket";

const org = "jive-sh";
const destination = "https://fiery-rat-314.convex.cloud";
const digitalOcean = "computeDigitalOcean";
const npm = "packageRegistryNpm";
const receipt = { organization: org, destination, npmCredentialMatches: false, npmDeploymentVariableMatches: false, digitalOcean: "pending", sourceStateUnchanged: false, freshEnoughForProviderRead: false, npmCheckBlocked: false };
let stage = "hosted credential";
let status: number | undefined;

function isRow(value: unknown): value is Row {
  return !!value && typeof value === "object";
}
function check(value: unknown): asserts value {
  if (!value) throw new Error("check failed");
}

// The fresh census guarantees these tables are small. A nonterminal page is treated as drift.
async function rows(query: Query, scope: string, table: string): Promise<Row[]> {
  const answer = await query("_system/cli/tableData", { table, order: "asc", paginationOpts: { cursor: null, numItems: 100 } }, scope);
  check(isRow(answer) && answer.isDone === true && Array.isArray(answer.page) && answer.page.every(isRow));
  return answer.page;
}
async function env(query: Query, name: string) {
  const answer = await query("_system/cli/queryEnvironmentVariables:get", { name });
  check(isRow(answer) && typeof answer.value === "string" && answer.value.length > 0);
  return answer.value;
}
async function openRow(key: string, row: Row, owner: string, system: string) {
  check(typeof row.sealed === "string" && typeof row.keyVersion === "number");
  const result = await openConnector(key, { sealed: row.sealed, keyVersion: row.keyVersion }, JSON.stringify([owner, system]));
  check(typeof result !== "string");
  return result.plaintext;
}
async function adminFunction(key: string, path: string, componentPath: string, args: Record<string, Value>) {
  const response = await fetch(destination + "/api/function", {
    method: "POST", redirect: "error",
    headers: { Authorization: "Convex " + key, "Content-Type": "application/json", "Convex-Client": "npm-1.48.0" },
    body: JSON.stringify({ path, componentPath, format: "convex_encoded_json", args: convexToJson(args) }),
  });
  status = response.status;
  check(response.ok);
  const answer = await response.json();
  check(answer.status === "success");
  return jsonToConvex(answer.value);
}

try {
  const token = process.env.CONVEX_TEAM_ACCESS_TOKEN?.trim();
  check(token);
  const api = { url: CONVEX_MANAGEMENT_API_URL, token };
  await withAdminRead(source, token, async readSource => {
    stage = "fresh source census";
    const current = await census(readSource);
    const totals = new Map(current.results.map(row => [row.scope + "/" + row.table, row]));
    const observedConnections = current.results.filter(row => /^(connections|npmConnections)$/.test(row.table) && row.total !== 0);
    check(current.gaps.length === 0 && observedConnections.length === 2);
    for (const table of [digitalOcean + "/connections", "accountKeys/npmConnections"]) {
      check(totals.get(table)?.total === 1 && totals.get(table)?.owners[org] === 1);
    }
    for (const mount of current.mounts.filter(mount => mount !== "accountKeys")) {
      for (const table of ["grants", "connectionUses", "accountAdmission"]) check(totals.get(mount + "/" + table)?.total === 0);
    }
    for (const mount of ["npmConnector", npm]) {
      for (const table of ["packages", "packageReservations", "provisioningClaims"]) check(totals.get(mount + "/" + table)?.total === 0);
    }
    check(totals.get("accountKeys/signingPasskeys")?.total === 0 && totals.get("accountKeys/workerSigningKeys")?.total === 0);
    check(current.results.filter(row => /grants/i.test(row.table)).every(row => row.total === 0));

    stage = "verified destination";
    const owners = (await rows(readSource, "", "organizations")).filter(row => row.name === org);
    check(owners.length === 1);
    const owner = owners[0]!;
    check(typeof owner._id === "string" && isRow(owner.convexServer));
    const ownerId = owner._id;
    const server = owner.convexServer;
    check(server.hosting === "managed" && server.url === destination && server.team === await teamOfToken(api));
    check(typeof server.team === "number");
    const project = await findProject(api, { team: server.team, slug: org });
    check(project?.slug === org);
    const production = await findProductionDeployment(api, { project, url: destination });
    check(production?.deploymentUrl === destination);
    stage = "destination deploy key";
    const deployKey = await createDeployKey(api, { deployment: production, name: "connector-copy-" + Date.now(), now: Date.now() });

    stage = "source envelopes";
    const [sourceDo] = await rows(readSource, digitalOcean, "connections");
    const [sourceNpm] = await rows(readSource, "accountKeys", "npmConnections");
    check(sourceDo?.organization === ownerId && sourceDo.system === "digitalocean" && sourceDo.shared !== true);
    check(sourceNpm?.organizationId === ownerId && sourceNpm.connector === "npm" && typeof sourceNpm.sealedToken === "string");
    const sourceKey = await env(readSource, "CONNECTION_KEY");
    const legacyKey = await Effect.runPromise(parseConnectionKey(sourceKey));
    check(legacyKey.version === sourceNpm.keyVersion);
    const npmToken = await Effect.runPromise(openLegacy(legacyKey, sourceNpm.sealedToken));
    const doBlob = await openRow(sourceKey, sourceDo, ownerId, "digitalocean");

    stage = "destination npm comparison";
    await withAdminRead(destination, token, async readDestination => {
      const destKey = await env(readDestination, "CONNECTION_KEY");
      try {
        const destNpm = (await rows(readDestination, npm, "connections")).filter(row => row.organization === org && row.system === "npm");
        check(destNpm.length === 1);
        const npmBlob = JSON.parse(await openRow(destKey, destNpm[0]!, org, "npm")) as unknown;
        check(isRow(npmBlob) && typeof npmBlob.token === "string");
        receipt.npmCredentialMatches = npmBlob.token === npmToken;
        const sourceNpmVariable = await readSource("_system/cli/queryEnvironmentVariables:get", { name: "NPM_TOKEN" });
        receipt.npmDeploymentVariableMatches = isRow(sourceNpmVariable) && sourceNpmVariable.value === npmToken;
      } catch {
        receipt.npmCheckBlocked = true;
      }

      stage = "destination DigitalOcean check";
      const destDo = await rows(readDestination, digitalOcean, "connections");
      check(isRow(sourceDo.account) && typeof sourceDo.account.id === "string" && typeof sourceDo.account.name === "string");
      check(Array.isArray(sourceDo.reach) && sourceDo.reach.every(value => typeof value === "string"));
      check(sourceDo.expiresAt === null || typeof sourceDo.expiresAt === "number");
      check(typeof sourceDo.refreshable === "boolean");
      receipt.freshEnoughForProviderRead = !sourceDo.refreshable || sourceDo.expiresAt === null || sourceDo.expiresAt > Date.now() + 120_000;
      const fields = { account: { id: sourceDo.account.id, name: sourceDo.account.name }, reach: sourceDo.reach, expiresAt: sourceDo.expiresAt, refreshable: sourceDo.refreshable };
      const matching = destDo.filter(row => row.organization === org && row.system === "digitalocean" && isRow(row.account) && row.account.id === fields.account.id);
      check(matching.length <= 1);

      let destinationId = matching[0]?._id;
      if (destinationId === undefined) {
        stage = "destination seal";
        // The helper registers no secret output when called from this temporary job.
        const cli = new ConvexCli({ packageDirectory: ".", base: { HOME: "", PATH: "" }, secrets: new Secrets({ write: () => {}, inGitHubActions: false }) });
        const sealed = await Effect.runPromise(cli.sealForImport({ target: { kind: "cloud", url: destination, deployKey: Redacted.make(deployKey) }, where: "verified org", mount: digitalOcean, credential: doBlob }));
        check(isRow(sealed) && sealed.status === "sealed" && sealed.organization === org && sealed.system === "digitalocean" && typeof sealed.sealed === "string" && typeof sealed.keyVersion === "number");
        check(await openRow(destKey, sealed, org, "digitalocean") === doBlob);
        stage = "source drift check before destination write";
        check(isDeepStrictEqual(await rows(readSource, digitalOcean, "connections"), [sourceDo]));
        check((await rows(readSource, digitalOcean, "grants")).length === 0);
        stage = "destination drift check before destination write";
        const latest = await rows(readDestination, digitalOcean, "connections");
        check(!latest.some(row => row.organization === org && row.system === "digitalocean" && isRow(row.account) && row.account.id === fields.account.id));
        stage = "destination store";
        const stored = await adminFunction(deployKey, "connection:store", digitalOcean, {
          organization: org, system: "digitalocean", ...fields, sealed: sealed.sealed, keyVersion: sealed.keyVersion,
        });
        check(isRow(stored) && typeof stored.connection === "string" && stored.replaced === null);
        destinationId = stored.connection;
        receipt.digitalOcean = "stored";
      }

      stage = "destination readback";
      const confirmed = (await rows(readDestination, digitalOcean, "connections")).find(row => row._id === destinationId);
      check(confirmed?.organization === org && confirmed.system === "digitalocean" && confirmed.shared !== true);
      check(isDeepStrictEqual(confirmed.account, fields.account) && isDeepStrictEqual(confirmed.reach, fields.reach));
      check(confirmed.expiresAt === fields.expiresAt && confirmed.refreshable === fields.refreshable);
      check(await openRow(destKey, confirmed, org, "digitalocean") === doBlob);
      receipt.digitalOcean = "verified";
      stage = "source readback";
      receipt.sourceStateUnchanged = isDeepStrictEqual(await rows(readSource, digitalOcean, "connections"), [sourceDo])
        && isDeepStrictEqual(await rows(readSource, "accountKeys", "npmConnections"), [sourceNpm]);
      check(receipt.sourceStateUnchanged);
    });
  });
  console.log("CONNECTOR_COPY=" + JSON.stringify(receipt));
} catch {
  console.log("CONNECTOR_COPY=" + JSON.stringify({ ...receipt, stoppedAt: stage, httpStatus: status }));
  process.exitCode = 1;
}
