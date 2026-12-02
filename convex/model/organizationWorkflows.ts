import { v, type Infer } from "convex/values";
import { Effect, Result, Schema } from "effect";

/**
 * The workflows installed on an organization's managed server, read from the server itself: the internal query
 * `workflows:installedWorkflows`, which jive-abstract-organization's `workflowFunctions` makes and an organization exports
 * from `src/convex/workflows.ts`. A server that exports no workflow functions has none. Only queries are run, so nothing is written.
 */

export const organizationWorkflows = v.union(
  v.object({
    status: v.literal("read"),
    workflows: v.array(v.object({
      name: v.string(),
      /** Tasks in a step now. */
      running: v.number(),
      /** Tasks waiting in front of a step. */
      waiting: v.number(),
      /** Tasks resting at each end state of the workflow's diagram, by the name it gives it. */
      ends: v.array(v.object({ name: v.string(), count: v.number() })),
    })),
  }),
  v.object({ status: v.literal("unreadable") }),
);

const FUNCTIONS = "_system/cli/modules:apiSpec";
const INSTALLED = "workflows:installedWorkflows";
/** What every organization's workers take tasks through, so its presence shows workflow functions whatever else the organization exposes. */
const TAKE = "workflows:take";

/** An HTTP action has no identifier. A module is named with its file's extension: `workflows.js:take`. */
const Functions = Schema.Array(Schema.Struct({ identifier: Schema.optionalKey(Schema.String) }));
const Installed = Schema.Array(Schema.Struct({
  name: Schema.String,
  registered: Schema.NullOr(Schema.Struct({
    queued: Schema.Number,
    inSteps: Schema.Number,
    ends: Schema.Array(Schema.Struct({ end: Schema.String, tasks: Schema.Number })),
  })),
}));

class Unreadable extends Error {}

async function runQuery<A>(input: { readonly url: string; readonly token: string; readonly path: string; readonly answer: Schema.Codec<A, unknown> }): Promise<A> {
  const response = await fetch(`${input.url}/api/query`, {
    method: "POST",
    signal: AbortSignal.timeout(15_000),
    redirect: "error",
    headers: { authorization: `Convex ${input.token}`, "content-type": "application/json" },
    body: JSON.stringify({ path: input.path, args: {}, format: "json" }),
  });
  const Answer = Schema.fromJsonString(Schema.Struct({ status: Schema.Literal("success"), value: input.answer }));
  const decoded = await Effect.runPromise(Effect.result(Schema.decodeUnknownEffect(Answer)(await response.text())));
  if (!response.ok || Result.isFailure(decoded)) throw new Unreadable(input.path);
  return decoded.success.value;
}

/** Reads them with `token`, a team access token of the server's own team. Never with anything the server answered but this. */
export async function readWorkflows(input: { readonly url: string; readonly token: string }): Promise<Infer<typeof organizationWorkflows>> {
  try {
    const functions = await runQuery({ ...input, path: FUNCTIONS, answer: Functions });
    const exposed = new Set(functions.flatMap(({ identifier }) => identifier === undefined ? [] : identifier.replace(/\.js:/, ":")));
    if (!exposed.has(INSTALLED)) return exposed.has(TAKE) ? { status: "unreadable" } : { status: "read", workflows: [] };
    const installed = await runQuery({ ...input, path: INSTALLED, answer: Installed });
    return {
      status: "read",
      workflows: installed.map(({ name, registered }) => ({
        name,
        running: registered?.inSteps ?? 0,
        waiting: registered?.queued ?? 0,
        ends: (registered?.ends ?? []).map(({ end, tasks }) => ({ name: end, count: tasks })),
      })).sort((left, right) => left.name.localeCompare(right.name)),
    };
  } catch {
    return { status: "unreadable" };
  }
}
