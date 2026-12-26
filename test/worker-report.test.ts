import { expect, test } from "bun:test";
import { actionGeneric } from "convex/server";
import { v } from "convex/values";
import { convexTest } from "convex-test";
import schema from "../convex/schema";
import computeSchema from "../node_modules/jive-connector-digitalocean/dist/component/schema";
import { Option, Struct } from "effect";
import { withNulls } from "./support/calls";

/** The route a DigitalOcean worker's droplet posts its result to, in front of a compute component whose report is recorded. */
const PATH = "/connectors/compute/digitalocean/worker-report";
const REPORT = { worker: "jive-worker-0123abcd", secret: "f".repeat(64), exitCode: 0, timedOut: false, outputBase64: btoa("compiled 20 units\n") };

function fixture(answer: "accepted" | "refused") {
  const t = convexTest(schema, {
    "../convex/_generated/api.js": () => import("../convex/_generated/api.js"),
    "../convex/http.ts": () => import("../convex/http"),
  });
  const reported: Array<Record<string, unknown>> = [];
  t.registerComponent("computeDigitalOcean", computeSchema, {
    "../compute/_generated/api.ts": () => import("../node_modules/jive-connector-digitalocean/dist/component/_generated/api"),
    "../compute/reports.ts": async () => ({
      report: actionGeneric({
        args: { worker: v.string(), secret: v.string(), exitCode: v.union(v.number(), v.null()), timedOut: v.boolean(), outputBase64: v.string() },
        handler: async (_ctx, args) => {
          reported.push(args);
          return { status: answer };
        },
      }),
    }),
  });
  return { t, reported };
}

const post = (t: ReturnType<typeof fixture>["t"], body: string) => t.fetch(PATH, { method: "POST", headers: { "content-type": "application/json" }, body });

test("a droplet's report goes to the compute component as it was sent, and a taken one is answered 204", async () => {
  const { t, reported } = fixture("accepted");
  const response = await post(t, JSON.stringify(REPORT));
  expect(response.status).toBe(204);
  expect(reported).toEqual([REPORT]);
});

test("a report the component refuses is answered 403, saying nothing more", async () => {
  const { t } = fixture("refused");
  const response = await post(t, JSON.stringify({ ...REPORT, ...withNulls({ exitCode: Option.none() }), timedOut: true }));
  expect(response.status).toBe(403);
  expect(await response.text()).toBe("");
});

test.each([
  { name: "a body that isn't JSON", body: "worker=jive-worker-0123abcd" },
  { name: "a report with no secret", body: JSON.stringify(Struct.omit(REPORT, ["secret"])) },
  { name: "an exit code that isn't a number", body: JSON.stringify({ ...REPORT, exitCode: "0" }) },
] satisfies ReadonlyArray<{ name: string; body: string }>)("$name is refused 400 before the component is asked", async ({ body }) => {
  const { t, reported } = fixture("accepted");
  expect((await post(t, body)).status).toBe(400);
  expect(reported).toEqual([]);
});

test("a body larger than a report can be is refused 413 before the component is asked", async () => {
  const { t, reported } = fixture("accepted");
  expect((await post(t, JSON.stringify({ ...REPORT, outputBase64: "A".repeat(200 * 1024) }))).status).toBe(413);
  expect(reported).toEqual([]);
});
