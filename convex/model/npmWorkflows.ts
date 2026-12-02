import type { Workflow } from "./workflowValues";

import { json, namesInRange, record, request, requireTime } from "./npmRegistry";

const REGISTRY = "https://registry.npmjs.org/";
const METADATA_CONCURRENCY = 8;
// Leave time to record a failure before Convex's action deadline.
const COLLECTION_BUDGET_MS = 8 * 60 * 1000;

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

/** Only registry metadata is fetched. Nothing from a package is downloaded or run. */
export async function collectNpmWorkflows(
  organizations: readonly string[],
  stage: (workflows: Workflow[]) => Promise<unknown>,
  fetchNpm = fetch,
): Promise<void> {
  const deadline = Date.now() + COLLECTION_BUDGET_MS;
  const prefixes = ["jive-agentic-workflow-", ...new Set(organizations.map((org) => "@" + org.toLowerCase() + "/agentic-workflow-"))];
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
