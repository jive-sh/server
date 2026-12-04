import { Effect } from "effect";
import { open } from "jive-abstract-connector";
import { isDeepStrictEqual } from "node:util";
import { open as openLegacy, parseConnectionKey } from "../convex/model/sealing";
import { census, source, withAdminRead, type Query, type Row } from "./inventory-socket";
import { requireValue, row } from "./physical-connector-cleanup";

const jive = "jive-sh";
const jiveDestination = "https://fiery-rat-314.convex.cloud";
const empiresDestination = "https://colorful-crane-140.convex.cloud";
const compute = "computeDigitalOcean";
const npm = "packageRegistryNpm";
const stage = { where: "hosted credential" };

async function documents(query: Query, table: string, scope = ""): Promise<Row[]> {
  const result = await query("_system/cli/tableData", { table, order: "asc", paginationOpts: { cursor: null, numItems: 100 } }, scope);
  requireValue(row(result) && result.isDone === true && Array.isArray(result.page) && result.page.every(row), "table incomplete");
  return result.page;
}
async function connectionKey(query: Query) {
  const value = await query("_system/cli/queryEnvironmentVariables:get", { name: "CONNECTION_KEY" });
  requireValue(row(value) && typeof value.value === "string", "connection key unavailable");
  return value.value;
}
async function credential(key: string, data: Row, owner: string, system: string) {
  requireValue(typeof data.sealed === "string" && typeof data.keyVersion === "number", "unrecognized connection envelope");
  const result = await open(key, { sealed: data.sealed, keyVersion: data.keyVersion }, JSON.stringify([owner, system]));
  requireValue(typeof result !== "string", "connection cannot be opened");
  return result.plaintext;
}

try {
  const token = process.env.CONVEX_TEAM_ACCESS_TOKEN?.trim();
  requireValue(token, "hosted credential unavailable");
  await withAdminRead(source, token, async query => {
    stage.where = "source counts and snapshot cache";
    const live = await census(query);
    requireValue(live.gaps.length === 0, "incomplete source census");
    const owners = await documents(query, "organizations");
    requireValue(owners.length === 2 && live.organizations.some(org => org.name === jive && org.target === jiveDestination)
      && live.organizations.some(org => org.name === "open-empires" && org.target === empiresDestination), "unexpected owners or deployment");
    const snapshots = live.results.some(entry => entry.scope === "root" && entry.table === "organizationSnapshots") ? await documents(query, "organizationSnapshots") : [];
    const sourceRows = (scope: string, table: string, organization: string) =>
      live.results.find(entry => entry.scope === scope && entry.table === table)?.owners[organization] ?? 0;
    const sourceReceipts = owners.map(owner => {
      requireValue(typeof owner.name === "string", "invalid owner");
      const snapshotRows = snapshots.filter(snapshot => snapshot.organizationId === owner._id);
      const cached = snapshotRows.flatMap(snapshot => {
        const workflows = snapshot.workflows;
        if (!row(workflows) || !row(workflows.value) || !Array.isArray(workflows.value.resourceBindings)) return [];
        return [workflows.value.resourceBindings.length];
      });
      return {
        organization: owner.name,
        connectorConnections: live.results.filter(entry => entry.table === "connections").reduce((total, entry) => total + (entry.owners[owner.name as string] ?? 0), 0),
        connectorGrants: live.results.filter(entry => entry.table === "grants").reduce((total, entry) => total + (entry.owners[owner.name as string] ?? 0), 0),
        legacyNpm: sourceRows("accountKeys", "npmConnections", owner.name),
        npmSigningPasskeys: sourceRows("accountKeys", "signingPasskeys", owner.name),
        workerSigningKeys: sourceRows("accountKeys", "workerSigningKeys", owner.name),
        snapshotRows: snapshotRows.length,
        snapshotsWithCachedBindingField: cached.length,
        cachedResourceBindings: cached.reduce((total, count) => total + count, 0),
      };
    });
    requireValue(["signingPasskeys", "workerSigningKeys"].every(table => live.results.some(entry => entry.scope === "accountKeys" && entry.table === table && entry.total !== null)), "signing table census incomplete");
    requireValue(live.results.filter(entry => entry.table === "connections" || entry.table === "grants" || entry.table === "npmConnections").every(entry => !entry.owners["<unresolved>"]), "unresolved source connector rows");
    console.log("CUTOVER_SOURCE_AUDIT=" + JSON.stringify({ byOrganization: sourceReceipts, snapshotRows: snapshots.length }));
    stage.where = "source credential rows";
    const owner = owners.find(row => row.name === jive)!;
    requireValue(typeof owner._id === "string", "invalid jive-sh owner");
    const sourceId = owner._id;
    stage.where = "source DigitalOcean table";
    const doRows = await documents(query, "connections", compute);
    stage.where = "source legacy npm table";
    const npmRows = await documents(query, "npmConnections", "accountKeys");
    stage.where = "source ownership comparison";
    requireValue(doRows.length === 1 && npmRows.length === 1 && doRows[0]!.organization === sourceId && npmRows[0]!.organizationId === sourceId, "unexpected source copy set");
    stage.where = "source sealing key read";
    const mainKey = await connectionKey(query);
    stage.where = "source legacy npm envelope";
    const legacy = await Effect.runPromise(parseConnectionKey(mainKey));
    const legacyNpm = npmRows[0]!;
    requireValue(legacy.keyVersion === legacyNpm.keyVersion && typeof legacyNpm.sealedToken === "string", "legacy npm envelope changed");
    const sourceNpm = await Effect.runPromise(openLegacy(legacy, legacyNpm.sealedToken));
    stage.where = "source DigitalOcean envelope";
    const sourceDo = await credential(mainKey, doRows[0]!, sourceId, "digitalocean");

    stage.where = "jive-sh destination comparison";
    await withAdminRead(jiveDestination, token, async destinationQuery => {
      const key = await connectionKey(destinationQuery);
      const destDo = (await documents(destinationQuery, "connections", compute)).filter(row => row.organization === jive && row.system === "digitalocean");
      const destNpm = (await documents(destinationQuery, "connections", npm)).filter(row => row.organization === jive && row.system === "npm");
      let matchingDigitalOcean = 0;
      for (const item of destDo) {
        if (["account", "reach", "expiresAt", "refreshable"].every(field => isDeepStrictEqual(item[field], doRows[0]![field]))
          && await credential(key, item, jive, "digitalocean") === sourceDo) matchingDigitalOcean++;
      }
      let matchingNpm = 0;
      for (const item of destNpm) {
        const blob: unknown = JSON.parse(await credential(key, item, jive, "npm"));
        if (row(blob) && blob.token === sourceNpm) matchingNpm++;
      }
      console.log("CUTOVER_COPY_AUDIT=" + JSON.stringify({
        organization: jive, destination: jiveDestination, digitalOceanRows: destDo.length, npmRows: destNpm.length,
        matchingDigitalOcean, matchingNpm, providerCalls: 0,
      }));
      requireValue(destDo.length === 1 && destNpm.length === 1 && matchingDigitalOcean === 1 && matchingNpm === 1, "destination comparison did not match");
    });
    const openEmpires = sourceReceipts.find(entry => entry.organization === "open-empires");
    requireValue(openEmpires?.connectorConnections === 0 && openEmpires.connectorGrants === 0 && openEmpires.legacyNpm === 0, "Open Empires source has migration work");
    console.log("CUTOVER_COPY_AUDIT=" + JSON.stringify({ organization: "open-empires", destination: empiresDestination, fromSource: 0 }));
  });
} catch {
  console.error("CUTOVER_AUDIT_STOP=" + stage.where);
  process.exitCode = 1;
}
