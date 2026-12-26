import { v, type Infer } from "convex/values";
import { Array as Arr, Option, Result, Schema } from "effect";
import { workflowResourceBinding, type WorkflowResourceBinding } from "./workflowCatalog";

/**
 * The workflows installed on an organization's managed server, read from the server itself: the internal query
 * `workflows:installedWorkflows`, which jive-abstract-organization's `workflowFunctions` makes and an organization exports
 * from `src/convex/workflows.ts`. A server that exports no workflow functions has none. Only queries are run, so nothing is written.
 */

export const organizationWorkflows = v.union(
  v.object({
    status: v.literal("read"),
    workflows: v.array(
      v.object({
        name: v.string(),
        /** Tasks in a step now. */
        running: v.number(),
        /** Tasks waiting in front of a step. */
        waiting: v.number(),
        /** Tasks resting at each end state of the workflow's diagram, by the name it gives it. */
        ends: v.array(v.object({ name: v.string(), count: v.number() })),
      }),
    ),
    /** Absent when the server has none to read, and when they couldn't be read. */
    resourceBindings: v.optional(v.array(workflowResourceBinding)),
  }),
  v.object({ status: v.literal("unreadable") }),
);

const FUNCTIONS = "_system/cli/modules:apiSpec";
const INSTALLED = "workflows:installedWorkflows";
/** What every organization's workers take tasks through, so its presence shows workflow functions whatever else the organization exposes. */
const TAKE = "workflows:take";
const BIND_RESOURCE = "workflows:bindResource";
const TABLE_DATA = "_system/cli/tableData";

/** An HTTP action has no identifier. A module is named with its file's extension: `workflows.js:take`. */
const Functions = Schema.Array(Schema.Struct({ identifier: Schema.OptionFromOptionalKey(Schema.String) }));
/** `registered` is null for a workflow the server hasn't registered yet, which has no tasks. */
const Installed = Schema.Array(
  Schema.Struct({
    name: Schema.String,
    registered: Schema.OptionFromNullOr(
      Schema.Struct({
        queued: Schema.Number,
        inSteps: Schema.Number,
        ends: Schema.Array(Schema.Struct({ end: Schema.String, tasks: Schema.Number })),
      }),
    ),
  }),
);
const NOT_REGISTERED = { queued: 0, inSteps: 0, ends: [] };
const BindingPage = Schema.Struct({
  page: Schema.Array(
    Schema.Struct({
      workflow: Schema.String,
      resource: Schema.String,
      provider: Schema.String,
      type: Schema.String,
      connection: Schema.String,
      instance: Schema.String,
    }),
  ),
  isDone: Schema.Boolean,
  continueCursor: Schema.String,
});
const encodePage = Schema.encodeSync(Schema.Struct({ cursor: Schema.OptionFromNullOr(Schema.String), numItems: Schema.Number }));

class Unreadable extends Error {}

interface Server {
  readonly url: string;
  readonly token: string;
}

async function runQuery<A>(
  { url, token }: Server,
  query: { readonly path: string; readonly args: object; readonly answer: Schema.Codec<A, unknown> },
): Promise<A> {
  const response = await fetch(`${url}/api/query`, {
    method: "POST",
    signal: AbortSignal.timeout(15_000),
    redirect: "error",
    headers: { authorization: `Convex ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ path: query.path, args: query.args, format: "json" }),
  });
  const Answer = Schema.fromJsonString(Schema.Struct({ status: Schema.Literal("success"), value: query.answer }));
  const decoded = Schema.decodeUnknownResult(Answer)(await response.text());
  if (!response.ok || Result.isFailure(decoded)) throw new Unreadable(query.path);
  return decoded.success.value;
}

async function readBindings(server: Server, names: ReadonlySet<string>): Promise<WorkflowResourceBinding[]> {
  let maybeCursor: Option.Option<string> = Option.none();
  const bindings: WorkflowResourceBinding[] = [];
  for (let page = 0; page < 20; page++) {
    const result: typeof BindingPage.Type = await runQuery(server, {
      path: TABLE_DATA,
      answer: BindingPage,
      args: { table: "resourceBindings", order: "asc", paginationOpts: encodePage({ cursor: maybeCursor, numItems: 50 }) },
    });
    bindings.push(...result.page.filter(({ workflow }) => names.has(workflow)));
    if (result.isDone) return bindings;
    if (Option.contains(maybeCursor, result.continueCursor)) break;
    maybeCursor = Option.some(result.continueCursor);
  }
  throw new Unreadable(TABLE_DATA);
}

/** Reads them with `token`, a team access token of the server's own team. Never with anything the server answered but this. */
export async function readWorkflows(server: Server): Promise<Infer<typeof organizationWorkflows>> {
  try {
    const functions = await runQuery(server, { path: FUNCTIONS, args: {}, answer: Functions });
    const exposed = new Set(Arr.getSomes(functions.map(({ identifier }) => identifier)).map((identifier) => identifier.replace(/\.js:/, ":")));
    if (!exposed.has(INSTALLED)) return exposed.has(TAKE) ? { status: "unreadable" } : { status: "read", workflows: [] };
    const installed = await runQuery(server, { path: INSTALLED, args: {}, answer: Installed });
    const bindings =
      installed.length > 0 && exposed.has(BIND_RESOURCE)
        ? await readBindings(server, new Set(installed.map(({ name }) => name))).then(
            (resourceBindings) => ({ resourceBindings }),
            () => ({}),
          )
        : {};
    return {
      status: "read",
      ...bindings,
      workflows: installed
        .map(({ name, registered }) => {
          const { queued, inSteps, ends } = Option.getOrElse(registered, () => NOT_REGISTERED);
          return { name, running: inSteps, waiting: queued, ends: ends.map(({ end, tasks }) => ({ name: end, count: tasks })) };
        })
        .sort((left, right) => left.name.localeCompare(right.name)),
    };
  } catch {
    return { status: "unreadable" };
  }
}
