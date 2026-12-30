import { afterEach, expect, test } from "bun:test";
import { Option } from "effect";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { publishedWorkflows } from "../convex/model/npmWorkflowDefinition";
import { readNpmCompletion, readNpmWorkflowMetadata } from "../convex/model/npmWorkflowArchive";
import { answerRequests } from "./support/calls";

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
const expected = [{ name: "fixture", inputs: [], resources: [{ name: "code", provider: "git-host", type: "repository" }] }];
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
  expect(publishedWorkflows(fixture("export const fixture = { task, endStates: [] } as const;"))).toEqual([{ name: "fixture", inputs: [], resources: [] }]);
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

test("current generated defaults, imported resources and task fields can be read without running the package", () => {
  const files = fixture('import { task } from "./task"; import { resources } from "./models"; export const fixture = { task, resources };');
  files.set(
    generated + "fixture.ts",
    Buffer.from(
      'import { fixture as settings } from "../fixture"; export const fixture = Workflow.make({ ...Workflow.WORKFLOW_DEFAULTS, name: "fixture", ...settings });',
    ),
  );
  files.set("package/src/models.ts", Buffer.from('export const resources = { code: { provider: "git-host", type: "repository" } };'));
  files.set(
    "package/src/task.ts",
    Buffer.from(`
      const flags = { enabled: Schema.Boolean };
      const Priority = Schema.Literals(["urgent", "routine"]);
      const Count = Schema.Int.check(Schema.isGreaterThan(0));
      export const task = TaskSchema.makeWithFiles({
        fields: Schema.Struct({
          ...flags,
          owner: Schema.OptionFromOptionalKey(Schema.String),
          count: Count.pipe(Schema.withDecodingDefaultKey(Effect.succeed(1))),
          priority: Priority,
          detail: Schema.Array(Schema.String),
        }),
        files: []
      });
      throw new Error("never run");
    `),
  );
  expect(publishedWorkflows(files)).toEqual([
    {
      name: "fixture",
      resources: [{ name: "code", provider: "git-host", type: "repository" }],
      inputs: [
        { name: "enabled", input: { _tag: "Boolean" } },
        { name: "owner", input: { _tag: "FreeText" } },
        { name: "count", input: { _tag: "Number" } },
        { name: "priority", input: { _tag: "Choice", options: ["urgent", "routine"] } },
        { name: "detail", input: { _tag: "Json" } },
      ],
    },
  ]);
});

test("create metadata uses literal hosting keys, deduplicates replacements and leaves computed options unevaluated", async () => {
  const name = "jive-abstract-example";
  const payload = archive(
    new Map([
      [
        "package/src/create/abstract-create.ts",
        Buffer.from(`
          const HOSTING = new Map([["managed", "managed"], ["self-hosted", "selfHosted"]]);
          export const abstractCreate = { inputs: {
            hosting: CreateInput.Choice({ *options() { return [...HOSTING.keys()]; } }),
            remote: CreateInput.Choice({ *options() { return yield* fetchRemote(); } })
          } } satisfies AbstractCreate;
          throw new Error("never run");
        `),
      ],
    ]),
  );
  const version = "1.2.3";
  const integrity = "sha512-" + createHash("sha512").update(payload).digest("base64");
  const archiveUrl = registry + name + "/-/" + name + "-" + version + ".tgz";
  const urls: string[] = [];
  useFetch(async ({ url }) => {
    urls.push(url);
    if (url === archiveUrl) return new Response(payload);
    return Response.json({
      name,
      version,
      dist: { tarball: archiveUrl, integrity },
      jive: { abstract: { replacements: { a: "organization", b: "organization", c: "unsafe\nkey" } } },
    });
  });
  expect(await readNpmCompletion(name, "abstraction", Option.none())).toEqual(
    Option.some({
      kind: "abstraction",
      version,
      inputs: [
        { name: "organization", input: { _tag: "FreeText" } },
        { name: "hosting", input: { _tag: "Choice", options: ["managed", "self-hosted"] } },
        { name: "remote", input: { _tag: "FreeText" } },
      ],
    }),
  );
  expect(await readNpmCompletion(name, "abstraction", Option.some(version))).toEqual(Option.none());
  expect(urls).toEqual([registry + name + "/latest", archiveUrl, registry + name + "/latest"]);
});
