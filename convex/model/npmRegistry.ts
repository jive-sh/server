const REPLICATION = "https://replicate.npmjs.com/registry/_all_docs";
const PAGE_SIZE = 100;

export function requireTime(deadline: number): void {
  if (Date.now() >= deadline) throw new Error("npm collection exceeded its time budget");
}

export const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

export async function request(fetchNpm: typeof fetch, url: URL, operation: string, headers?: HeadersInit): Promise<Response> {
  try {
    return await fetchNpm(url, { headers, signal: AbortSignal.timeout(15_000), redirect: "error" });
  } catch {
    throw new Error(operation + " failed");
  }
}

export async function json(response: Response, operation: string): Promise<unknown> {
  if (!response.ok) throw new Error(operation + " returned HTTP " + response.status);
  try {
    return await response.json();
  } catch {
    throw new Error(operation + " returned invalid JSON");
  }
}

/**
 * Read the complete ordered range. npm's startkey is inclusive, so discard just the repeated key.
 * Check a terminal page even for a short response. If a cursor was unpublished, the next page starts after it.
 */
export async function* namesInRange(fetchNpm: typeof fetch, prefix: string, deadline: number): AsyncGenerator<string[]> {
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
