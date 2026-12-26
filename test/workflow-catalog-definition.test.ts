import { afterEach, expect, test } from "bun:test";
import { Option, Schema } from "effect";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { publishedWorkflows } from "../convex/model/npmWorkflowDefinition";
import { readNpmWorkflowMetadata } from "../convex/model/npmWorkflowArchive";
import { readWorkflows } from "../convex/model/organizationWorkflows";
import { answerRequests, fieldsOf, withNulls } from "./support/calls";

const packageName = "jive-agentic-workflow-fixture";
const registry = "https://registry.npmjs.org/";
const tarball = registry + packageName + "/-/" + packageName + "-1.0.0.tgz";
const generated = "package/src/generated/";
const fixture = (settings: string) =>
  new Map(
    Object.entries({
      [generated + "workflows.ts"]: 'import { fixture } from "./fixture"; export const workflows = [fixture] as const;',
      [generated + "fixture.ts"]:
        'import { fixture as settings } from "../fixture"; export const fixture = Workflow.make({ name: "fixture", ...settings, events: {}, steps: () => ({}), lines: [] });',
      "package/src/fixture.ts": settings,
    }).map(([name, source]) => [name, Buffer.from(source)]),
  );
const expected = [{ name: "fixture", resources: [{ name: "code", provider: "git-host", type: "repository" }] }];
const declared =
  'const provider = "git-host"; const resources = { code: { provider, type: "repository" } }; export const fixture = { task, resources } as const;';

function archive(files: Map<string, Buffer>) {
  const blocks = [...files].flatMap(([name, content]) => {
    const header = Buffer.alloc(512);
    header.write(name);
    header.write(content.length.toString(8), 124);
    header.write("0", 156);
    return [header, content, Buffer.alloc((512 - (content.length % 512)) % 512)];
  });
  return gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]));
}

let restoreFetch = () => {};
const useFetch = (answer: (request: Request) => Promise<Response>) => {
  restoreFetch = answerRequests(answer);
};
afterEach(() => {
  restoreFetch();
});

test("reads generated definitions and their settings without evaluating package code", () => {
  expect(publishedWorkflows(fixture(declared + ' throw new Error("never run");'))).toEqual(expected);
  expect(publishedWorkflows(fixture("export const fixture = { task, endStates: [] } as const;"))).toEqual([{ name: "fixture", resources: [] }]);
  expect(() => publishedWorkflows(fixture("export const fixture = { task, resources: makeResources() };"))).toThrow(
    "unsupported published workflow definition",
  );
  expect(() => publishedWorkflows(fixture("export const fixture = { task, ...fromUnknown };"))).toThrow("unsupported published workflow definition");
});

test("verifies registry tarball and never follows a tarball outside the exact package version", async () => {
  const payload = archive(fixture(declared));
  let manifestUrl = tarball;
  let integrity = "sha512-" + createHash("sha512").update(payload).digest("base64");
  const urls: string[] = [];
  useFetch(async ({ url, redirect }) => {
    urls.push(url);
    expect(redirect).toBe("error");
    if (url === registry + packageName + "/latest") return Response.json({ name: packageName, version: "1.0.0", dist: { tarball: manifestUrl, integrity } });
    expect(url).toBe(tarball);
    return new Response(payload);
  });
  const ready = await readNpmWorkflowMetadata(packageName, Option.none());
  expect(ready).toEqual({ status: "ready", version: "1.0.0", workflows: expected });
  expect(urls).toHaveLength(2);
  expect(await readNpmWorkflowMetadata(packageName, Option.some(ready))).toBe(ready);
  expect(urls).toHaveLength(3);
  manifestUrl = "https://elsewhere.invalid/workflow.tgz";
  expect(await readNpmWorkflowMetadata(packageName, Option.none())).toEqual({ status: "unavailable", version: "1.0.0" });
  expect(urls).toHaveLength(4);
  manifestUrl = tarball;
  integrity = "sha512-wrong";
  expect(await readNpmWorkflowMetadata(packageName, Option.none())).toEqual({ status: "unavailable", version: "1.0.0" });
});

test("workflow snapshots read only bindings of installed workflows from the same managed target", async () => {
  const binding = { workflow: "fixture", resource: "code", provider: "git-host", type: "repository", connection: "github:local", instance: "local/repo" };
  const pages: Array<Option.Option<string>> = [];
  const decodeTable = Schema.decodeUnknownSync(
    Schema.Struct({ table: Schema.Literal("resourceBindings"), paginationOpts: Schema.Struct({ cursor: Schema.OptionFromNullOr(Schema.String) }) }),
  );
  useFetch(async (request) => {
    expect(request.url).toBe("https://canonical.convex.cloud/api/query");
    const { path, args } = fieldsOf(await request.json());
    const value = (value: unknown) => Response.json({ status: "success", value });
    if (path === "_system/cli/modules:apiSpec") return value([{ identifier: "workflows.js:installedWorkflows" }, { identifier: "workflows.js:bindResource" }]);
    if (path === "workflows:installedWorkflows") return value([{ name: "fixture", ...withNulls({ registered: Option.none() }) }]);
    expect(path).toBe("_system/cli/tableData");
    const maybeCursor = decodeTable(args).paginationOpts.cursor;
    pages.push(maybeCursor);
    return Option.isNone(maybeCursor)
      ? value({ page: [{ ...binding, workflow: "stale" }], isDone: false, continueCursor: "second" })
      : value({ page: [{ ...binding, _id: "ignored" }], isDone: true, continueCursor: "end" });
  });
  expect(await readWorkflows({ url: "https://canonical.convex.cloud", token: "fixture" })).toEqual({
    status: "read",
    workflows: [{ name: "fixture", running: 0, waiting: 0, ends: [] }],
    resourceBindings: [binding],
  });
  expect(pages).toEqual([Option.none(), Option.some("second")]);
});
