"use node";

import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { publishedWorkflows } from "./npmWorkflowDefinition";
import type { PublishedWorkflowMetadata } from "./workflowCatalog";

const registry = "https://registry.npmjs.org/";
const registryResponseLimit = 8 * 1024 * 1024;
const unpackedLimit = 32 * 1024 * 1024;

async function readResponse(url: string, limit = registryResponseLimit): Promise<Buffer> {
  const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(10_000) });
  if (!response.ok || !response.body) throw new Error("npm package response unavailable");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks, size);
      size += value.byteLength;
      if (size > limit) throw new Error("npm package response exceeds the catalog limit");
      chunks.push(value);
    }
  } finally {
    await reader.cancel();
  }
}

/** Reads regular entries into memory, without extracting paths or following archive links. */
function archiveSources(compressed: Buffer) {
  const archive = gunzipSync(compressed, { maxOutputLength: unpackedLimit });
  const sources = new Map<string, Uint8Array>();
  const field = (offset: number, size: number) => archive.toString("utf8", offset, offset + size).split("\0", 1)[0];
  for (let offset = 0; offset + 512 <= archive.length;) {
    const name = field(offset, 100);
    if (name === "") return sources;
    const prefix = field(offset + 345, 155);
    const path = prefix ? prefix + "/" + name : name;
    const length = field(offset + 124, 12).trim();
    if (!/^[0-7]+$/.test(length)) throw new Error("invalid npm archive size");
    const size = Number.parseInt(length, 8);
    const start = offset + 512;
    offset = start + Math.ceil(size / 512) * 512;
    if (offset > archive.length) throw new Error("truncated npm archive");
    const kind = archive[start - 512 + 156];
    if ((kind === 0 || kind === 48) && path.startsWith("package/src/") && path.endsWith(".ts")) {
      if (sources.has(path)) throw new Error("duplicate workflow source");
      sources.set(path, archive.subarray(start, start + size));
    }
  }
  throw new Error("npm archive has no end marker");
}

export async function readNpmWorkflowMetadata(name: string, known?: PublishedWorkflowMetadata): Promise<PublishedWorkflowMetadata> {
  let version: string | null = null;
  try {
    if (!/^jive-agentic-workflow-[a-z0-9][a-z0-9._-]*$/.test(name) || name.length > 214) throw new Error("invalid workflow package name");
    const manifest: { name?: unknown; version?: unknown; dist?: { integrity?: unknown; tarball?: unknown } } =
      JSON.parse((await readResponse(registry + encodeURIComponent(name) + "/latest", 512_000)).toString("utf8"));
    if (manifest.name !== name || typeof manifest.version !== "string" ||
        !/^\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/.test(manifest.version) || manifest.version.length > 128) {
      throw new Error("invalid npm workflow version");
    }
    version = manifest.version;
    if (known?.status === "ready" && known.version === version) return known;
    const tarball = registry + name + "/-/" + name + "-" + version + ".tgz";
    if (manifest.dist?.tarball !== tarball || typeof manifest.dist.integrity !== "string") throw new Error("invalid npm workflow archive metadata");
    const compressed = await readResponse(tarball);
    const integrity = "sha512-" + createHash("sha512").update(compressed).digest("base64");
    if (manifest.dist.integrity !== integrity) throw new Error("npm workflow archive integrity mismatch");
    return { status: "ready", version, workflows: publishedWorkflows(archiveSources(compressed)) };
  } catch {
    return { status: "unavailable", version };
  }
}
