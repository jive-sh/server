import { afterEach, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { ConvexError } from "convex/values";
import { api, internal } from "../convex/_generated/api";
import { verifyRequiredRepository } from "../convex/model/requiredResources";
import { readWorkflows } from "../convex/model/organizationWorkflows";
import { sha256Hex } from "../convex/model/tokens";
import schema from "../convex/schema";
import { answerRequests, rememberVariables, withNulls } from "./support/calls";
import { Option, Schema } from "effect";

/** What this server does with the answers of npm, of Convex's API and of an organization's own server. */

const restoreVariables = rememberVariables(["CONVEX_TEAM_ID", "CONVEX_TEAM_ACCESS_TOKEN", "CONVEX_MANAGEMENT_API_URL", "FEEDBACK_NPM_REGISTRY_URL"]);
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

test("a repository is taken as verified only from the recorded server, in a full answer, and only the one asked about", async () => {
  Object.assign(process.env, { CONVEX_TEAM_ID: "7", CONVEX_TEAM_ACCESS_TOKEN: "team-token", CONVEX_MANAGEMENT_API_URL: "https://management.example" });
  const url = "https://acme.convex.cloud";
  const repository = { id: "acme/infra", immutableId: "1", ownerImmutableId: "2", owner: "acme", name: "infra" };
  const verified = { status: "success", value: { status: "verified", repository } };
  const deployment = (name: string, deploymentUrl: string) => [{ name, deploymentUrl, deploymentType: "prod", kind: "cloud" }];
  const ask = async (serverAnswer: () => Response, server: { readonly team: number; readonly url: string }) => {
    let asked = 0;
    answerWith((request) => {
      const path = new URL(request.url);
      if (path.origin !== "https://management.example") {
        asked += 1;
        return serverAnswer();
      }
      if (path.pathname.endsWith("/projects/acme")) return Response.json({ id: 1, slug: "acme" });
      if (path.pathname.endsWith("/projects/jive-server")) return Response.json({ id: 2, slug: "jive-server" });
      return Response.json(path.pathname.startsWith("/projects/1/") ? deployment("acme-1", url) : deployment("own-1", "https://own.convex.cloud"));
    });
    const answer = await verifyRequiredRepository({
      organization: "acme",
      server: { hosting: "managed", ...server },
      ownerToken: "owner",
      choice: { resource: "infrastructureRepository", connection: "github:1", instance: repository.id },
    });
    return { answer, asked };
  };
  const recorded = { team: 7, url };
  expect(await ask(() => Response.json(verified), recorded)).toEqual({ answer: { status: "verified", repository }, asked: 1 });
  expect(await ask(() => Response.json(verified), { team: 8, url })).toEqual({
    answer: { status: "refused", reason: "the Convex server of acme is not in Jive's Convex team" },
    asked: 0,
  });
  expect(await ask(() => Response.json(verified, { status: 500 }), recorded)).toMatchObject({ answer: { status: "refused" }, asked: 1 });
  const another = { status: "success", value: { status: "verified", repository: { ...repository, id: "acme/other" } } };
  expect(await ask(() => Response.json(another), recorded)).toEqual({
    answer: { status: "refused", reason: "The organization server verified a different repository." },
    asked: 1,
  });
});

test("a workflow list stands when its bindings can't be read, or don't end within twenty pages, and shows none", async () => {
  const listed = { status: "read", workflows: [{ name: "review", running: 0, waiting: 0, ends: [] }] };
  const read = async (page: (asked: number) => Response): Promise<unknown> => {
    let pages = 0;
    answerWith(async (request) => {
      const { path } = JSON.parse(await request.text());
      if (path === "_system/cli/modules:apiSpec")
        return Response.json({ status: "success", value: [{ identifier: "workflows.js:installedWorkflows" }, { identifier: "workflows.js:bindResource" }] });
      if (path === "workflows:installedWorkflows")
        return Response.json({ status: "success", value: [{ name: "review", ...withNulls({ registered: Option.none() }) }] });
      pages += 1;
      return page(pages);
    });
    return { read: await readWorkflows({ url: "https://acme.convex.cloud", token: "team-token" }), pages };
  };
  expect(await read(() => new Response("", { status: 500 }))).toEqual({ read: listed, pages: 1 });
  const binding = { workflow: "review", resource: "code", provider: "git-host", type: "repository", connection: "github:1", instance: "acme/site" };
  const endless = (asked: number) => Response.json({ status: "success", value: { page: [binding], isDone: false, continueCursor: `page-${asked}` } });
  expect(await read(endless)).toEqual({ read: listed, pages: 20 });
});

test("a reading is saved only for the server and the team it was made of", async () => {
  const t = convexTest(schema, {
    "../convex/_generated/api.js": () => import("../convex/_generated/api.js"),
    "../convex/organizationSnapshots.ts": () => import("../convex/organizationSnapshots"),
  });
  const url = "https://acme.convex.cloud";
  const organizationId = await t.run(({ db }) => db.insert("organizations", { name: "acme", convexServer: { hosting: "managed", url, team: 7 } }));
  const publish = (target: { readonly url: string; readonly team: number }) =>
    t.mutation(internal.organizationSnapshots.publish, {
      reading: { kind: "workflows", organizationId, target, sampledAt: 1, value: { status: "read", workflows: [] } },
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
