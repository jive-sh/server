import { v, type Infer } from "convex/values";
import { json, namesInRange, record, request, requireTime } from "./npmRegistry";

const prefix = "jive-abstract-connector-";
export const abstractConnector = v.object({ kind: v.string(), name: v.string(), packageName: v.string() });
type AbstractConnector = Infer<typeof abstractConnector>;

export function abstractCategory(kind: string): AbstractConnector {
  return { kind, name: kind[0]!.toUpperCase() + kind.slice(1).replaceAll("-", " "), packageName: prefix + kind };
}

export async function collectConnectorCategories(fetchNpm: typeof fetch = fetch): Promise<AbstractConnector[]> {
  const categories: AbstractConnector[] = [];
  const deadline = Date.now() + 60_000;
  for await (const names of namesInRange(fetchNpm, prefix, deadline)) {
    for (const packageName of names) {
      requireTime(deadline);
      const kind = packageName.slice(prefix.length);
      if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(kind)) continue;
      const operation = "npm metadata for " + packageName;
      const response = await request(fetchNpm, new URL(packageName + "/latest", "https://registry.npmjs.org/"), operation);
      if (response.status === 404 || response.status === 410) continue;
      const manifest = record(await json(response, operation));
      if (manifest === undefined || manifest.name !== packageName || typeof manifest.version !== "string") {
        throw new Error(operation + " was missing the latest manifest");
      }
      if (manifest.private === true) continue;
      categories.push(abstractCategory(kind));
    }
  }
  return categories;
}
