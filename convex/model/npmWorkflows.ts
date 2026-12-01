import type { Workflow } from "./workflowValues";

const REPLICATION = "https://replicate.npmjs.com/registry/_all_docs";
const REGISTRY = "https://registry.npmjs.org/";
const PAGE_SIZE = 100;
const METADATA_CONCURRENCY = 8;
// Leave time to record a failure before Convex's action deadline.
const COLLECTION_BUDGET_MS = 8 * 60 * 1000;

function requireTime(deadline: number): void {
  if (Date.now() >= deadline) throw new Error("npm workflow collection exceeded its time budget");
}

const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

async function request(fetchNpm: typeof fetch, url: URL, operation: string, headers?: HeadersInit): Promise<Response> {
  try {
    return await fetchNpm(url, { headers, signal: AbortSignal.timeout(15_000), redirect: "error" });
  } catch {
    throw new Error(operation + " failed");
  }
}

async function json(response: Response, operation: string): Promise<unknown> {
  if (!response.ok) throw new Error(operation + " returned HTTP " + response.status);
  try {
    return await response.json();
  } catch {
    throw new Error(operation + " returned invalid JSON");
  }
}

function githubRepository(repository: unknown): string | null {
  const address = typeof repository === "string" ? repository : record(repository)?.url;
  if (typeof address !== "string") return null;
  // npm uses git+https for Git repositories. Only canonical GitHub repo URLs go to the reader.
  const match = /^(?:git\+)?https:\/\/github\.com\/([a-z\d-]+)\/([a-z\d_.-]+)\/?$/i.exec(address);
  if (match === null) return null;
  const repo = match[2]!.replace(/\.git$/i, "");
  return repo === "" || repo === "." || repo === ".." ? null : "https://github.com/" + match[1] + "/" + repo;
}

async function fromLatest(fetchNpm: typeof fetch, name: string): Promise<Workflow | null> {
  const operation = "npm metadata for " + name;
  const response = await request(fetchNpm, new URL(encodeURIComponent(name), REGISTRY), operation, { accept: "application/json" });
  // A package can disappear between enumerating its name and reading its metadata.
  if (response.status === 404 || response.status === 410) return null;
  const data = record(await json(response, operation));
  if (data === undefined) throw new Error(operation + " was not a package document");
  const time = record(data.time);
  if (time?.unpublished !== undefined) return null;
  const tags = record(data["dist-tags"]);
  if (tags !== undefined && tags.latest === undefined) return null;
  const version = tags?.latest;
  const manifest = typeof version === "string" ? record(record(data.versions)?.[version]) : undefined;
  if (typeof version !== "string" || manifest === undefined || manifest.name !== name || manifest.version !== version) {
    throw new Error(operation + " was missing the latest manifest");
  }
  const exports = record(manifest.exports);
  const target = exports?.["./workflows"];
  if (manifest.private === true || (typeof manifest.deprecated === "string" && manifest.deprecated.trim() !== "")
      || !Object.hasOwn(exports ?? {}, "./workflows")
      || !(typeof target === "string" ? target.length > 0 : typeof target === "object" && target !== null)) return null;

  const timestamp = time?.[version];
  const publishedAt = typeof timestamp === "string" ? Date.parse(timestamp) : NaN;
  if (!Number.isFinite(publishedAt)) throw new Error(operation + " was missing its latest publish time");
  const description = typeof manifest.description === "string"
    ? [...manifest.description.replace(/[\p{Cc}\s]+/gu, " ").trim()].slice(0, 500).join("")
    : "";
  return {
    name, description, version, publishedAt,
    repositoryUrl: githubRepository(manifest.repository),
    npmUrl: "https://www.npmjs.com/package/" + name.split("/").map(encodeURIComponent).join("/"),
  };
}

/**
 * Read the complete ordered range. npm's startkey is inclusive, so discard just the repeated key.
 * Check a terminal page even for a short response. If a cursor was unpublished, the next page starts after it.
 */
async function* namesInRange(fetchNpm: typeof fetch, prefix: string, deadline: number): AsyncGenerator<string[]> {
  const end = prefix.slice(0, -1) + "."; // An exclusive upper bound for every key beginning with the final hyphen.
  let start = prefix;
  let continued = false;
  for (;;) {
    requireTime(deadline);
    const url = new URL(REPLICATION);
    url.search = new URLSearchParams({
      startkey: JSON.stringify(start), endkey: JSON.stringify(end), inclusive_end: "false", limit: String(PAGE_SIZE),
    }).toString();
    const operation = "npm name range " + prefix;
    const response = await request(fetchNpm, url, operation, { "npm-replication-opt-in": "true" });
    const rows = record(await json(response, operation))?.rows;
    if (!Array.isArray(rows)) throw new Error(operation + " was missing its rows");
    const names: string[] = [];
    let previous: string | undefined;
    for (const row of rows) {
      const id = record(row)?.id;
      if (typeof id !== "string" || !id.startsWith(prefix) || id < start || (previous !== undefined && id <= previous)) {
        throw new Error(operation + " returned keys outside its ordered range");
      }
      previous = id;
      if (id.length > prefix.length && !(continued && id === start)) names.push(id);
    }
    if (names.length > 0) yield names;
    if (previous === undefined || (continued && previous === start)) return;
    start = previous;
    continued = true;
  }
}

/** Only registry metadata is fetched. Nothing from a package is downloaded or run. */
export async function collectNpmWorkflows(
  organizations: readonly string[],
  stage: (workflows: Workflow[]) => Promise<unknown>,
  fetchNpm = fetch,
): Promise<void> {
  const deadline = Date.now() + COLLECTION_BUDGET_MS;
  const prefixes = ["jive-agentic-", ...new Set(organizations.map((org) => "@" + org.toLowerCase() + "/agentic-workflow-"))];
  for (const prefix of prefixes) {
    for await (const names of namesInRange(fetchNpm, prefix, deadline)) {
      for (let start = 0; start < names.length; start += METADATA_CONCURRENCY) {
        requireTime(deadline);
        const batch = await Promise.all(names.slice(start, start + METADATA_CONCURRENCY).map((name) => fromLatest(fetchNpm, name)));
        const found = batch.filter((item): item is Workflow => item !== null);
        if (found.length > 0) await stage(found);
      }
    }
  }
}
