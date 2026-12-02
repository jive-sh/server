export {};

// Run only after deploying the schema that removed these three derived tables.
if (process.env.JIVE_DEPLOY_ENVIRONMENT !== "latest") process.exit(0);
const deployKey = process.env.CONVEX_DEPLOY_KEY;
const deployment = "adventurous-viper-740";
if (!deployKey?.startsWith("prod:" + deployment + "|")) {
  throw new Error("The package index migration requires the production deployment key.");
}

async function convex(...args: string[]) {
  const child = Bun.spawn(["bunx", "--no-install", "convex", ...args], { stdout: "pipe", stderr: "inherit" });
  const output = await new Response(child.stdout).text();
  if (await child.exited !== 0) throw new Error("Convex " + args[0] + " failed.");
  return output;
}

const tables = (await convex("data")).trim().split(/\r?\n/);
const retired = ["workflowCatalog", "workflowCatalogPages", "connectorCategories"].filter((name) => tables.includes(name));
if (retired.length > 0) {
  // Use the same table deletion endpoint as the Convex Data dashboard.
  const response = await fetch("https://" + deployment + ".convex.cloud/api/delete_tables", {
    method: "POST",
    headers: { Authorization: "Convex " + deployKey, "Content-Type": "application/json" },
    body: JSON.stringify({ tableNames: retired, componentId: null }),
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error("Removing retired package catalog tables returned HTTP " + response.status);
  const remaining = (await convex("data")).trim().split(/\r?\n/);
  if (retired.some((name) => remaining.includes(name))) throw new Error("The retired package catalog tables still exist.");
  console.info("Removed retired package catalog tables:", retired.join(", "));
}

async function indexedNames() {
  const rows = (await convex("data", "packageIndex", "--limit", "1000", "--format", "jsonArray")).trim();
  const entries: { name: string; kind: string; firstSeenAt: number }[] = rows ? JSON.parse(rows) : [];
  return entries.map(({ name, kind, firstSeenAt }) => ({ name, kind, firstSeenAt }))
    .sort((left, right) => left.name.localeCompare(right.name, "en"));
}

// The scheduled action is the sole writer. During the migration observe its first two minutes.
let index = await indexedNames();
if (retired.length > 0 || index.length === 0) {
  console.info("Package index after deployment:", JSON.stringify(index));
  await Bun.sleep(70_000);
  index = await indexedNames();
}
console.info("Production package index:", JSON.stringify(index));
if (index.length === 0) throw new Error("The package index is empty after a scheduled run.");
