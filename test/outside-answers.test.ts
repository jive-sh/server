import { afterEach, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { ConvexError } from "convex/values";
import { api, internal } from "../convex/_generated/api";
import { utcMonth } from "../convex/model/organizationSnapshot";
import { sha256Hex } from "../convex/model/tokens";
import schema from "../convex/schema";
import { answerRequests, rememberVariables } from "./support/calls";
import { Option, Schema } from "effect";

/** What this server does with the answers of npm and Convex's API. */

const restoreVariables = rememberVariables(["FEEDBACK_NPM_REGISTRY_URL"]);
let restoreFetch = () => {};
afterEach(() => {
  restoreFetch();
  restoreVariables();
});

const answerWith = (answer: (request: Request) => Promise<Response> | Response) => {
  restoreFetch = answerRequests(answer);
};

async function refusal(call: Promise<unknown>): Promise<unknown> {
  const answer = await call.catch((cause: unknown) => cause);
  if (!(answer instanceof ConvexError)) throw new Error("the call wasn't refused");
  return answer.data;
}

test("a billing reading is saved only for the server and the team it was made of", async () => {
  const t = convexTest(schema, {
    "../convex/_generated/api.js": () => import("../convex/_generated/api.js"),
    "../convex/organizationSnapshots.ts": () => import("../convex/organizationSnapshots"),
  });
  const url = "https://acme.convex.cloud";
  const now = Date.now();
  const month = utcMonth(now);
  const organizationId = await t.run(({ db }) => db.insert("organizations", { name: "acme", convexServer: { hosting: "managed", url, team: 7 } }));
  const publish = (target: { readonly url: string; readonly team: number }) =>
    t.mutation(internal.organizationSnapshots.publish, {
      reading: { kind: "billing", organizationId, target, sampledAt: now, month, value: { status: "unavailable" } },
    });
  const saved = () => t.run(({ db }) => db.query("organizationSnapshots").withIndex("by_creation_time").take(256));
  await publish({ url, team: 8 });
  await publish({ url: "https://other.convex.cloud", team: 7 });
  expect(await saved()).toEqual([]);
  await publish({ url, team: 7 });
  expect(await saved()).toHaveLength(1);
});

const encodeVersion = Schema.encodeSync(Schema.Struct({ version: Schema.OptionFromNullOr(Schema.String) }));

test("a workflow package's metadata is taken only from a manifest of that package", async () => {
  const t = convexTest(schema, {
    "../convex/_generated/api.js": () => import("../convex/_generated/api.js"),
    "../convex/workflowCatalogSync.ts": () => import("../convex/workflowCatalogSync"),
    "../convex/workflowCatalogIndex.ts": () => import("../convex/workflowCatalogIndex"),
  });
  const name = "jive-agentic-workflow-sample";
  await t.run(({ db }) => db.insert("publicPackageNames", { name, kind: "workflow", firstSeenAt: 1 }));
  const urls: string[] = [];
  const answerFor = (named: string) => {
    answerWith((request) => {
      urls.push(request.url);
      return Response.json({ name: named, version: "1.0.0", dist: { tarball: "https://elsewhere.example/x.tgz", integrity: "sha512-x" } });
    });
  };
  const versionSaved = async (named: string) => {
    answerFor(named);
    await t.action(internal.workflowCatalogSync.refresh, {});
    return await t.query(internal.workflowCatalogIndex.page, { after: "" });
  };
  expect(await versionSaved("another-package")).toEqual([{ name, metadata: { status: "unavailable" as const, ...encodeVersion({ version: Option.none() }) } }]);
  expect(await versionSaved(name)).toEqual([{ name, metadata: { status: "unavailable", version: "1.0.0" } }]);
  expect(urls.filter((url) => url.includes("elsewhere"))).toEqual([]);
});

test("a post names only a package npm answers as that package, and not a private one", async () => {
  const t = convexTest(schema, {
    "../convex/_generated/api.js": () => import("../convex/_generated/api.js"),
    "../convex/feedback.ts": () => import("../convex/feedback"),
  });
  const sessionToken = "session";
  const now = Date.now();
  await t.run(async ({ db }) => {
    const accountId = await db.insert("accounts", { username: "owner", webAuthnUserId: "owner", createdAt: now });
    await db.insert("sessions", { accountId, tokenHash: await sha256Hex(sessionToken), origin: "browser", createdAt: now, expiresAt: now + 60_000 });
  });
  process.env["FEEDBACK_NPM_REGISTRY_URL"] = "https://registry.example/";
  const post = { sessionToken, section: "workflows" as const, title: "Title", body: "Body", packageName: "sample" };
  for (const manifest of [
    { name: "another", version: "1.0.0" },
    { name: "sample", version: "1.0.0", private: true },
  ]) {
    answerWith(() => Response.json(manifest));
    expect(await refusal(t.action(api.feedback.createPost, post))).toBe("That public npm package was not found.");
  }
  answerWith(() => Response.json({ name: "sample", version: "1.0.0" }));
  const postId = await t.action(api.feedback.createPost, post);
  const kept = await t.mutation(api.feedback.createComment, { sessionToken, postId, body: "First" });
  const removed = await t.mutation(api.feedback.createComment, { sessionToken, postId, body: "Second" });
  await t.mutation(api.feedback.deleteComment, { sessionToken, commentId: removed });
  const vote = (commentId: typeof kept) => t.mutation(api.feedback.voteComment, { sessionToken, commentId, vote: 1 });
  expect(await vote(kept)).toEqual({ score: 1, myVote: 1 });
  expect(await refusal(vote(removed))).toBe("That discussion is unavailable.");
  await t.mutation(api.feedback.deletePost, { sessionToken, postId });
  expect(await refusal(vote(kept))).toBe("That discussion is unavailable.");
});
