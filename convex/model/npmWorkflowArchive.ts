"use node";

import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { Option, Schema } from "effect";
import { publishedCreateInputs, publishedWorkflows } from "./npmWorkflowDefinition";
import { publishedConnectMethods } from "./npmConnectorInputs";
import { completionIdentifier, publicInputs, type CompletionMetadata } from "./completionIndex";
import type { PublishedWorkflowMetadata } from "./workflowCatalog";

const registry = "https://registry.npmjs.org/";
const registryResponseLimit = 8 * 1024 * 1024;
const unpackedLimit = 32 * 1024 * 1024;

async function readResponse(url: string, limit = registryResponseLimit): Promise<Buffer> {
  const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(10_000) });
  const maybeBody = Option.fromNullOr(response.body);
  if (!response.ok || Option.isNone(maybeBody)) throw new Error("npm package response unavailable");
  const reader = maybeBody.value.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const read = await reader.read();
      if (read.done) return Buffer.concat(chunks, size);
      size += read.value.byteLength;
      if (size > limit) throw new Error("npm package response exceeds the catalog limit");
      chunks.push(read.value);
    }
  } finally {
    await reader.cancel();
  }
}

/** Reads regular entries into memory, without extracting paths or following archive links. */
function archiveSources(compressed: Buffer) {
  const archive = gunzipSync(compressed, { maxOutputLength: unpackedLimit });
  const sources = new Map<string, Uint8Array>();
  const field = (offset: number, size: number) => archive.toString("utf8", offset, offset + size).replace(/\0.*$/s, "");
  for (let offset = 0; offset + 512 <= archive.length;) {
    const name = field(offset, 100);
    if (name === "") return sources;
    const prefix = field(offset + 345, 155);
    const path = prefix ? prefix + "/" + name : name;
    const length = field(offset + 124, 12).trim();
    if (!/^[0-7]+$/.test(length)) throw new Error("invalid npm archive size");
    const size = Number.parseInt(length, 8);
    const kind = archive.readUInt8(offset + 156);
    const start = offset + 512;
    offset = start + Math.ceil(size / 512) * 512;
    if (offset > archive.length) throw new Error("truncated npm archive");
    const source = path === "package/package.json" || (path.startsWith("package/") && (path.endsWith(".ts") || path.endsWith(".js")));
    if ((kind === 0 || kind === 48) && source && !path.split("/").includes("..")) {
      if (sources.has(path) || sources.size >= 8000) throw new Error("invalid package source list");
      sources.set(path, archive.subarray(start, start + size));
    }
  }
  throw new Error("npm archive has no end marker");
}

const Manifest = Schema.fromJsonString(
  Schema.Struct({
    name: Schema.String,
    version: Schema.String.check(Schema.isPattern(/^\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/), Schema.isMaxLength(128)),
    dist: Schema.OptionFromOptionalKey(Schema.Unknown),
    deprecated: Schema.OptionFromOptionalKey(Schema.String),
    jive: Schema.OptionFromOptionalKey(Schema.Unknown),
  }),
);
const Archive = Schema.Struct({ tarball: Schema.String, integrity: Schema.String });

/** The manifest of the package's latest version, its archive's place and hash still unchecked. */
async function latestManifest(name: string): Promise<typeof Manifest.Type> {
  if (!/^jive-(?:agentic-workflow|abstract|connector)-[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) || name.length > 214) {
    throw new Error("invalid catalog package name");
  }
  const manifest = Schema.decodeUnknownSync(Manifest)((await readResponse(registry + encodeURIComponent(name) + "/latest", 512_000)).toString("utf8"));
  if (manifest.name !== name) throw new Error("invalid npm package version");
  return manifest;
}

async function sourcesOf(name: string, { version, dist }: typeof Manifest.Type) {
  const archive = Schema.decodeUnknownSync(Archive)(Option.getOrThrow(dist));
  const tarball = registry + name + "/-/" + name + "-" + version + ".tgz";
  if (archive.tarball !== tarball) throw new Error("invalid npm package archive metadata");
  const compressed = await readResponse(tarball);
  const integrity = "sha512-" + createHash("sha512").update(compressed).digest("base64");
  if (archive.integrity !== integrity) throw new Error("npm package archive integrity mismatch");
  return archiveSources(compressed);
}

/** The answer clients read when npm or a package's archive can't be: its version, or null when that is unknown too. */
const encodeUnavailable = Schema.encodeSync(Schema.Struct({ status: Schema.Literal("unavailable"), version: Schema.OptionFromNullOr(Schema.String) }));

/** What the package's latest version publishes: `maybeKnown` itself when that is still the latest. */
export async function readNpmWorkflowMetadata(name: string, maybeKnown: Option.Option<PublishedWorkflowMetadata>): Promise<PublishedWorkflowMetadata> {
  let maybeVersion: Option.Option<string> = Option.none();
  try {
    const manifest = await latestManifest(name);
    const { version } = manifest;
    maybeVersion = Option.some(version);
    if (Option.isSome(manifest.deprecated)) return encodeUnavailable({ status: "unavailable", version: maybeVersion });
    const maybeCurrent = Option.filter(maybeKnown, (known) => known.status === "ready" && known.version === version);
    if (Option.isSome(maybeCurrent)) return maybeCurrent.value;
    return { status: "ready", version, workflows: publishedWorkflows(await sourcesOf(name, manifest)) };
  } catch {
    return encodeUnavailable({ status: "unavailable", version: maybeVersion });
  }
}

const readTemplate = Schema.decodeUnknownOption(
  Schema.Struct({ abstract: Schema.Struct({ replacements: Schema.Record(Schema.String, Schema.String) }) }),
);

/** Check npm once per version. A failed fetch leaves the previous entry in place for the following pass to retry. */
export async function readNpmCompletion(
  name: string,
  kind: "abstraction" | "connector",
  maybeVersion: Option.Option<string>,
): Promise<Option.Option<CompletionMetadata>> {
  try {
    const manifest = await latestManifest(name);
    const { version } = manifest;
    const omitted = { kind: "unavailable", version } as const;
    if (Option.isSome(manifest.deprecated)) return Option.some(omitted);
    if (Option.contains(maybeVersion, version)) return Option.none();
    if (kind === "abstraction") {
      const maybeTemplate = Option.flatMap(manifest.jive, readTemplate);
      if (Option.isNone(maybeTemplate)) return Option.some(omitted);
      const inputs = publishedCreateInputs(await sourcesOf(name, manifest), maybeTemplate.value.abstract.replacements);
      return Option.some({ kind, version, inputs: publicInputs(inputs) });
    }
    const methods = publishedConnectMethods(await sourcesOf(name, manifest))
      .filter(({ id }) => completionIdentifier(id))
      .slice(0, 128)
      .map(({ id, inputs }) => ({ id, inputs: publicInputs(inputs) }));
    return Option.some({ kind, version, methods });
  } catch {
    return Option.none();
  }
}
