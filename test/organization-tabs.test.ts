import { afterEach, describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import type { FunctionArgs } from "convex/server";
import { internal, api } from "../convex/_generated/api";
import schema from "../convex/schema";
import packageRegistryNpmSchema from "../node_modules/jive-connector-npm/dist/component/schema";
import gitHostGithubSchema from "../node_modules/jive-connector-github/dist/component/schema";
import { billingOf } from "../convex/model/organizationBilling";
import type { Id } from "../convex/_generated/dataModel";
import { sha256Hex } from "../convex/model/tokens";
import { Array as Arr, Option, Record, Schema, Struct } from "effect";
import {
  answerRequests,
  emptyResponse,
  encodeRole,
  firstOf,
  insertInto,
  maybe,
  nthOf,
  present,
  rememberVariables,
  rowWriter,
  withNulls,
} from "./support/calls";
import { optionalField } from "../convex/model/optionalField";

/** What the app's organization tabs read: who may, what each answers, and that nothing but the named server is asked. */

const TEAM = 551884;
const TEAM_TOKEN = "team-token-for-tests";
const SERVER = "https://a.example";
const NOT_A_MEMBER = "This organization is unavailable to this account.";
const NOT_SIGNED_IN = "The session token opens no live session. Sign in again.";

const modules = {
  "../convex/_generated/api.js": () => import("../convex/_generated/api.js"),
  "../convex/connections.ts": () => import("../convex/connections"),
  "../convex/connectorSignIns.ts": () => import("../convex/connectorSignIns"),
  "../convex/organizationSnapshots.ts": () => import("../convex/organizationSnapshots"),
  "../convex/organizations.ts": () => import("../convex/organizations"),
  "../convex/organizationMemberships.ts": () => import("../convex/organizationMemberships"),
};
const packageRegistryNpmModules = {
  "../component/_generated/api.ts": () => import("../node_modules/jive-connector-npm/dist/component/_generated/api"),
  "../component/connection.ts": () => import("../node_modules/jive-connector-npm/dist/component/connection"),
  "../component/resource.ts": () => import("../node_modules/jive-connector-npm/dist/component/resource"),
  "../component/fixture.ts": rowWriter,
};
const gitHostGithubModules = {
  "../github/_generated/api.ts": () => import("../node_modules/jive-connector-github/dist/component/_generated/api"),
  "../github/connection.ts": () => import("../node_modules/jive-connector-github/dist/component/connection"),
  "../github/deviceSignIn.ts": () => import("../node_modules/jive-connector-github/dist/component/deviceSignIn"),
  "../github/fixture.ts": rowWriter,
};

async function fixture() {
  const t = convexTest(schema, modules);
  t.registerComponent("packageRegistryNpm", packageRegistryNpmSchema, packageRegistryNpmModules);
  t.registerComponent("gitHostGithub", gitHostGithubSchema, gitHostGithubModules);
  const accounts = ["owner", "member", "stranger"] as const;
  const hashes = await Promise.all(accounts.map(sha256Hex));
  const ids = await t.run(async (ctx) => {
    const listed = await Promise.all(
      accounts.map(async (username, index) => {
        const accountId = await ctx.db.insert("accounts", { username, webAuthnUserId: username, createdAt: Date.now() });
        await ctx.db.insert("sessions", {
          accountId,
          tokenHash: nthOf(hashes, index),
          origin: "browser",
          createdAt: Date.now(),
          expiresAt: Date.now() + 60_000,
        });
        return accountId;
      }),
    );
    const owner = firstOf(listed);
    const member = nthOf(listed, 1);
    const stranger = nthOf(listed, 2);
    const a = await ctx.db.insert("organizations", {
      name: "org-a",
      seeded: true,
      githubOwner: { id: "1", login: "acme" },
      convexServer: { hosting: "managed", url: SERVER, team: TEAM },
    });
    const b = await ctx.db.insert("organizations", { name: "org-b", seeded: true, convexServer: { hosting: "managed", url: "https://b.example", team: TEAM } });
    await ctx.db.insert("organizationMemberships", { organizationId: a, accountId: owner, role: "owner" });
    await ctx.db.insert("organizationMemberships", { organizationId: a, accountId: member, role: "member" });
    await ctx.db.insert("organizationMemberships", { organizationId: b, accountId: stranger, role: "owner" });
    const repository = await ctx.db.insert("codeRepositories", { organizationId: a, repositoryId: "a", repositoryOwnerId: "1", owner: "acme", name: "site" });
    const foreign = await ctx.db.insert("codeRepositories", { organizationId: b, repositoryId: "b", repositoryOwnerId: "2", owner: "other", name: "site" });
    return { a, b, owner: owner, member: member, repository, foreign };
  });
  return { t, ...ids };
}

const restoreVariables = rememberVariables(["CONVEX_TEAM_ID", "CONVEX_TEAM_ACCESS_TOKEN", "CONNECTION_KEY", "GITHUB_WEB_URL"]);
let restoreFetch = () => {};
afterEach(() => {
  restoreFetch();
  restoreVariables();
});

/** Takes the organization's recorded server away. */
const removeServer = (t: Awaited<ReturnType<typeof fixture>>["t"], id: Id<"organizations">) =>
  t.run(async ({ db }) => {
    await db.replace(id, Struct.omit(await present(db.get(id)), ["convexServer"]));
  });

const decodeQuery = Schema.decodeUnknownSync(Schema.Struct({ path: Schema.String }));

/** Answers every request the functions make, recording each one's address, token and query. */
function serve(answer: (request: { readonly url: string; readonly maybeQuery: Option.Option<string> }) => Response | Promise<Response>) {
  process.env["CONVEX_TEAM_ID"] = String(TEAM);
  process.env["CONVEX_TEAM_ACCESS_TOKEN"] = TEAM_TOKEN;
  const requests: Array<{ readonly url: string; readonly authorization: string }> = [];
  restoreFetch = answerRequests(async (request) => {
    const maybeQuery = request.method === "POST" ? Option.some(decodeQuery(await request.json()).path) : Option.none();
    const authorization = Option.getOrThrow(Option.fromNullOr(request.headers.get("authorization")));
    requests.push({ url: request.url, authorization, ...optionalField("query", maybeQuery) });
    return await answer({ url: request.url, maybeQuery });
  });
  return requests;
}
const value = (answer: unknown) => Response.json({ status: "success", value: answer });
const refusalOf = (call: Promise<unknown>): Promise<unknown> =>
  call.then(
    () => "answered",
    (refusal: Error) => refusal.message,
  );

const USAGE = {
  seedStatus: "complete",
  metrics: {
    functionCalls: { unit: "calls", usage: { current_month: 10_000_000 } },
    queryMutationComputeGbHours: { unit: "GB-hours", usage: { current_month: 3 } },
    actionComputeConvexGbHours: { unit: "GB-hours", usage: { current_month: 100 } },
    actionComputeNodeJsGbHours: { unit: "GB-hours", usage: { current_month: 50 } },
    actionComputeCpuGbHours: { unit: "GB-hours", usage: { current_month: 9_999 } },
    databaseIoGb: { unit: "GB", usage: { current_month: 20 } },
    dataEgressGb: { unit: "GB", usage: { current_month: 10 } },
    searchQueryGb: { unit: "Query-GB", usage: { current_month: 30_000 } },
    aiGatewayCostDollars: { unit: "dollars", usage: { current_month: 2 } },
  },
};

describe("who may read them", () => {
  const calls = [
    {
      name: "connectors",
      call: (t: Awaited<ReturnType<typeof fixture>>["t"], args: { sessionToken: string; name: string }) => t.query(api.organizations.connectors, args),
    },
    {
      name: "workflows",
      call: (t: Awaited<ReturnType<typeof fixture>>["t"], args: { sessionToken: string; name: string }) => t.action(api.organizations.workflows, args),
    },
    {
      name: "billing",
      call: (t: Awaited<ReturnType<typeof fixture>>["t"], args: { sessionToken: string; name: string }) => t.action(api.organizations.billing, args),
    },
  ];
  test.each(calls)(
    "$name: another organization's owner is refused as for a missing one, a dead session is refused, and no server is asked",
    async ({ call }) => {
      const { t } = await fixture();
      const requests = serve(() => new Response("no", { status: 500 }));
      expect(await refusalOf(call(t, { sessionToken: "stranger", name: "org-a" }))).toContain(NOT_A_MEMBER);
      expect(await refusalOf(call(t, { sessionToken: "stranger", name: "missing" }))).toContain(NOT_A_MEMBER);
      expect(await refusalOf(call(t, { sessionToken: "nobody", name: "org-a" }))).toContain(NOT_SIGNED_IN);
      expect(requests).toEqual([]);
    },
  );

  test.each(calls)("$name: a removed member is refused at once", async ({ call }) => {
    const { t, a, member } = await fixture();
    serve(() => value([]));
    expect(await refusalOf(call(t, { sessionToken: "member", name: "org-a" }))).toBe("answered");
    await t.mutation(internal.organizationMemberships.set, { organizationId: a, accountId: member, ...encodeRole({ role: Option.none() }) });
    expect(await refusalOf(call(t, { sessionToken: "member", name: "org-a" }))).toContain(NOT_A_MEMBER);
  });
});

describe("connectors", () => {
  test("the app can start and poll GitHub only as the account that owns the selected organization", async () => {
    const { t, a, b, owner } = await fixture();
    await t.run((ctx) => ctx.db.insert("organizationMemberships", { organizationId: b, accountId: owner, role: "owner" }));
    process.env["CONNECTION_KEY"] = `1:${btoa("k".repeat(32))}`;
    process.env["GITHUB_WEB_URL"] = "http://127.0.0.1:37101";
    const requests: string[] = [];
    restoreFetch = answerRequests((request) => {
      requests.push(request.url);
      if (request.url !== "http://127.0.0.1:37101/login/device/code") throw new Error("Unexpected GitHub request");
      return Response.json({
        device_code: "d".repeat(40),
        user_code: "ABCD-2345",
        verification_uri: "https://github.com/login/device",
        expires_in: 900,
        interval: 5,
      });
    });
    const start = (sessionToken: string, organizationName: string) =>
      t.action(api.connections.start, { sessionToken, organizationName, system: "github", inputs: {} });
    const poll = (sessionToken: string, requestId: string) =>
      t.action(api.connections.poll, { sessionToken, requestId, organizationName: "org-a", system: "github" });
    expect(await start("member", "org-a")).toMatchObject({ status: "refused" });
    expect(await start("stranger", "org-a")).toMatchObject({ status: "refused" });
    expect(await start("nobody", "org-a")).toEqual({ status: "refused", reason: NOT_SIGNED_IN });
    // An owner's other organizations are no reason to sign in one that no GitHub account is bound to.
    await t.run(async (ctx) => {
      const unbound = await ctx.db.insert("organizations", { name: "org-unbound", seeded: true });
      await ctx.db.insert("organizationMemberships", { organizationId: unbound, accountId: owner, role: "owner" });
    });
    expect(await start("owner", "org-unbound")).toEqual({ status: "refused", reason: "This connector sign-in is unavailable." });
    expect(requests).toEqual([]);

    const started = await start("owner", "org-a");
    expect(started).toMatchObject({
      status: "waiting",
      step: { kind: "device-code", userCode: "ABCD-2345", verificationUrl: "https://github.com/login/device" },
    });
    if (started.status !== "waiting") throw new Error("Expected device authorization to start");
    expect(await poll("owner", started.requestId)).toMatchObject({ status: "waiting", step: { kind: "device-code" } });
    expect(await poll("stranger", started.requestId)).toMatchObject({ status: "refused" });
    expect(await poll("nobody", started.requestId)).toEqual({ status: "refused", reason: NOT_SIGNED_IN });
    await t.mutation(internal.organizationMemberships.set, { organizationId: a, accountId: owner, role: "member" });
    expect(await poll("owner", started.requestId)).toMatchObject({ status: "refused" });
    expect(requests).toEqual(["http://127.0.0.1:37101/login/device/code"]);
  });

  test("GitHub sign-in lists owned organizations and refuses unauthorized or token requests before exchange", async () => {
    const { t, b, owner } = await fixture();
    const requests = serve(() => new Response("unexpected exchange", { status: 500 }));
    const system = "github" as const;
    const connectable = (sessionToken: string) => t.query(api.connections.connectable, { sessionToken, system });
    const connect = (sessionToken: string, blob: string) => t.action(api.connections.connect, { sessionToken, system, blob });

    expect(await connectable("owner")).toEqual({ organizations: ["org-a"] });
    expect(await connectable("member")).toEqual({ organizations: [] });
    expect(await connectable("nobody")).toEqual({ organizations: [] });
    await t.run((ctx) => ctx.db.insert("organizationMemberships", { organizationId: b, accountId: owner, role: "owner" }));
    expect(await connectable("owner")).toEqual({ organizations: ["org-a", "org-b"] });

    const code = JSON.stringify({ code: "fixture", codeVerifier: "v".repeat(43), redirectUri: "http://127.0.0.1:51739/callback" });
    expect(await connect("nobody", code)).toEqual({ status: "refused", reason: NOT_SIGNED_IN });
    expect(await connect("member", code)).toMatchObject({ status: "refused" });
    expect(await connect("owner", "fixture-token")).toEqual({ status: "refused", reason: "Only a system's one-time code can be connected." });
    expect(requests).toEqual([]);
  });

  test("a member reads the three in order, with the organization's own repositories, packages and server", async () => {
    const { t, a, repository, foreign } = await fixture();
    for (const row of [
      { packageName: "@acme/site", codeRepositoryId: repository, trustedPublishers: [], lastProvisionedAt: 7 },
      { packageName: "@other/site", codeRepositoryId: foreign, trustedPublishers: [], lastProvisionedAt: 8 },
    ])
      await t.mutation(insertInto("packageRegistryNpm"), { table: "packages", row });
    const read = async (): Promise<ReadonlyArray<unknown>> => await t.query(api.organizations.connectors, { sessionToken: "member", name: "org-a" });
    const npm = (state: string) => ({
      kind: "npm",
      state,
      resources: { packages: [{ name: "@acme/site", codeRepository: { owner: "acme", name: "site" }, lastProvisionedAt: 7 }] },
    });
    const github = { kind: "github", state: "notConnected", account: "acme", resources: { repositories: [{ owner: "acme", name: "site" }] } };
    const convex = { kind: "convex", state: "connected", resources: { server: { hosting: "managed", url: SERVER } } };
    expect(await read()).toEqual([github, npm("notConnected"), convex]);
    const npmConnection = await t.mutation(insertInto("packageRegistryNpm"), {
      table: "connections",
      row: {
        organization: a,
        shared: false,
        system: "npm",
        account: { id: "npm-user", name: "acme-npm" },
        reach: ["*"],
        sealed: "sealed-token",
        keyVersion: 1,
        ...withNulls({ expiresAt: Option.none() }),
        refreshable: false,
        refreshLockedUntil: 0,
        connectedAt: 1,
      },
    });
    await t.mutation(insertInto("packageRegistryNpm"), {
      table: "connectionUses",
      row: { connection: npmConnection, organization: a, system: "npm", reach: ["*"] },
    });
    const connected = await read();
    expect(connected).toEqual([github, npm("connected"), convex]);
    expect(JSON.stringify(connected)).not.toContain("sealed");

    const connection = await t.mutation(insertInto("gitHostGithub"), {
      table: "connections",
      row: {
        organization: "account:fixture",
        shared: true,
        system: "github",
        account: { id: "42", name: "octocat" },
        reach: [],
        sealed: "sealed-github",
        keyVersion: 1,
        ...withNulls({ expiresAt: Option.none() }),
        refreshable: false,
        refreshLockedUntil: 0,
        connectedAt: 1,
      },
    });
    await t.mutation(insertInto("gitHostGithub"), { table: "connectionUses", row: { connection, organization: a, system: "github", reach: ["acme"] } });
    const withGithub = await read();
    expect(firstOf(withGithub)).toEqual({ ...github, state: "connected", account: "octocat" });
    expect(JSON.stringify(withGithub)).not.toContain("sealed-github");
  });

  test("an organization with nothing recorded answers three empty ones", async () => {
    const { t, member } = await fixture();
    await t.run(async (ctx) => {
      const organizationId = await ctx.db.insert("organizations", { name: "bare" });
      await ctx.db.insert("organizationMemberships", { organizationId, accountId: member, role: "member" });
    });
    expect(await t.query(api.organizations.connectors, { sessionToken: "member", name: "bare" })).toEqual([
      { kind: "github", state: "notConnected", resources: { repositories: [] } },
      { kind: "npm", state: "notConnected", resources: { packages: [] } },
      { kind: "convex", state: "notConnected", resources: {} },
    ]);
  });
});

describe("workflows", () => {
  const read = async (functions: unknown, installed: unknown = []) => {
    const { t } = await fixture();
    const requests = serve(({ maybeQuery }) => value(Option.contains(maybeQuery, "_system/cli/modules:apiSpec") ? functions : installed));
    return { answer: await t.action(api.organizations.workflows, { sessionToken: "member", name: "org-a" }), requests };
  };

  test("a server with no workflow functions has none, and only its functions are listed", async () => {
    const { answer, requests } = await read([{ identifier: "workflows.js:register" }, { functionType: "HttpAction" }]);
    expect(answer).toEqual({ status: "read", workflows: [] });
    expect<unknown>(requests).toEqual([{ url: `${SERVER}/api/query`, query: "_system/cli/modules:apiSpec", authorization: `Convex ${TEAM_TOKEN}` }]);
  });

  test("the installed workflows are answered by name, one not registered yet with no tasks", async () => {
    const { answer } = await read(
      [{ identifier: "workflows.js:installedWorkflows" }, { identifier: "workflows.js:take" }],
      [
        { name: "refine", usesAgents: true, registered: { version: 2, queued: 4, inSteps: 1, ends: [{ end: "Done", tasks: 9 }], budgets: {} } },
        { name: "check", usesAgents: false, ...withNulls({ registered: Option.none() }) },
      ],
    );
    expect(answer).toEqual({
      status: "read",
      workflows: [
        { name: "check", running: 0, waiting: 0, ends: [] },
        { name: "refine", running: 1, waiting: 4, ends: [{ name: "Done", count: 9 }] },
      ],
    });
  });

  test("workflow functions that don't say what they run, or answer in another shape, are unreadable, never empty", async () => {
    expect((await read([{ identifier: "workflows.js:take" }])).answer).toEqual({ status: "unreadable" });
    expect((await read([{ identifier: "workflows.js:installedWorkflows" }], [{ title: "refine" }])).answer).toEqual({ status: "unreadable" });
    expect((await read("not a list")).answer).toEqual({ status: "unreadable" });
  });

  test("the team token goes to no other team's server and no self-hosted one, and an organization with no server has none", async () => {
    const { t, a } = await fixture();
    const requests = serve(() => value([]));
    const readAs = () => t.action(api.organizations.workflows, { sessionToken: "member", name: "org-a" });
    await t.run((ctx) => ctx.db.patch(a, { convexServer: { hosting: "managed", url: SERVER, team: TEAM + 1 } }));
    expect(await readAs()).toEqual({ status: "unreadable" });
    await t.run((ctx) => ctx.db.patch(a, { convexServer: { hosting: "selfHosted", url: SERVER } }));
    expect(await readAs()).toEqual({ status: "unreadable" });
    await removeServer(t, a);
    expect(await readAs()).toEqual({ status: "read", workflows: [] });
    expect(requests).toEqual([]);
  });

  test("a member removed while the server is asked gets no answer", async () => {
    const { t, a, member } = await fixture();
    serve(async () => {
      await t.mutation(internal.organizationMemberships.set, { organizationId: a, accountId: member, ...encodeRole({ role: Option.none() }) });
      return value([]);
    });
    expect(await refusalOf(t.action(api.organizations.workflows, { sessionToken: "member", name: "org-a" }))).toContain(NOT_A_MEMBER);
  });
});

describe("billing", () => {
  const read = (t: Awaited<ReturnType<typeof fixture>>["t"], sessionToken = "owner") => t.action(api.organizations.billing, { sessionToken, name: "org-a" });

  test("a member who isn't an owner reads how it is hosted and no figures, and no server is asked", async () => {
    const { t } = await fixture();
    const requests = serve(() => Response.json(USAGE));
    expect(await read(t, "member")).toEqual({ hosting: "managed", usage: { status: "ownersOnly" } });
    expect(requests).toEqual([]);
  });

  test("the owner reads this month's lines with no Convex field name, the price table and its source", async () => {
    const { t } = await fixture();
    const requests = serve(() => Response.json(USAGE));
    const answer = await read(t);
    expect(answer).toMatchObject({
      hosting: "managed",
      usage: { status: "measured", complete: true, prices: { url: "https://www.convex.dev/pricing", readOn: "2026-12-01", plan: "Professional" } },
    });
    expect(JSON.stringify(answer)).not.toMatch(/[a-z]+(Gb|Calls|Dollars)\b/);
    expect(JSON.stringify(answer)).not.toContain(TEAM_TOKEN);
    expect(requests).toEqual([{ url: `${SERVER}/api/v1/get_current_usage`, authorization: `Convex ${TEAM_TOKEN}` }]);
  });

  test("a self-hosted server and none are named, and an unread or other team's one is unavailable, never zero", async () => {
    const { t, a } = await fixture();
    const requests = serve(() => new Response("detail", { status: 500 }));
    expect(await read(t)).toEqual({ hosting: "managed", usage: { status: "unavailable" } });
    requests.length = 0;
    await t.run((ctx) => ctx.db.patch(a, { convexServer: { hosting: "managed", url: SERVER, team: TEAM + 1 } }));
    expect(await read(t)).toEqual({ hosting: "managed", usage: { status: "unavailable" } });
    await t.run((ctx) => ctx.db.patch(a, { convexServer: { hosting: "selfHosted", url: SERVER } }));
    expect(await read(t)).toEqual({ hosting: "selfHosted" });
    await removeServer(t, a);
    expect(await read(t)).toEqual({ hosting: "none" });
    expect(requests).toEqual([]);
  });

  test("an owner removed or demoted while usage is read gets no figures", async () => {
    for (const maybeRole of [Option.some("member" as const), Option.none()]) {
      const { t, a, owner } = await fixture();
      serve(async () => {
        await t.mutation(internal.organizationMemberships.set, { organizationId: a, accountId: owner, ...encodeRole({ role: maybeRole }) });
        return Response.json(USAGE);
      });
      if (Option.isNone(maybeRole)) expect(await refusalOf(read(t))).toContain(NOT_A_MEMBER);
      else expect(await read(t)).toEqual({ hosting: "managed", usage: { status: "ownersOnly" } });
    }
  });
});

test("a server replaced while it is read is answered with nothing of the old one's", async () => {
  const { t, a } = await fixture();
  const replace = () => t.run((ctx) => ctx.db.patch(a, { convexServer: { hosting: "managed", url: `https://${crypto.randomUUID()}.example`, team: TEAM } }));
  serve(async ({ maybeQuery }) => {
    await replace();
    return Option.isNone(maybeQuery) ? Response.json(USAGE) : value([]);
  });
  expect(await t.action(api.organizations.workflows, { sessionToken: "owner", name: "org-a" })).toEqual({ status: "unreadable" });
  expect(await t.action(api.organizations.billing, { sessionToken: "owner", name: "org-a" })).toEqual({ hosting: "managed", usage: { status: "unavailable" } });
});

describe("the projected cost", () => {
  const usage = (changes: Readonly<Record<string, number>> = {}, seedStatus = "complete") => ({
    seedStatus,
    metrics: Object.entries(USAGE.metrics).map(
      ([
        metric,
        {
          unit,
          usage: { current_month },
        },
      ]) => ({ metric, unit, currentMonth: Option.getOrElse(Record.get(changes, metric), () => current_month) }),
    ),
  });
  /** A third of the way through April, so each figure is carried to three times itself. */
  const now = Date.UTC(2026, 3, 11);

  test("is the use so far carried to the month's end, at the published price past what the plan includes", () => {
    const billed = billingOf({ usage: usage(), now });
    const rounded = (cost: number) => Number(cost.toFixed(6));
    expect(billed.monthEndsAt).toBe(Date.UTC(2026, 4, 1));
    expect<unknown>(
      billed.lines.map((line) => ({
        label: line.label,
        ...optionalField("used", Option.fromUndefinedOr(line.value)),
        ...optionalField("projectedValue", Option.fromUndefinedOr(line.projectedValue)),
        ...optionalField("cost", Option.map(Option.fromUndefinedOr(line.projectedCost), rounded)),
      })),
    ).toEqual([
      { label: "Function calls", used: 10_000_000, projectedValue: 30_000_000, cost: 10 },
      { label: "Query and mutation compute", used: 3, projectedValue: 9, cost: 0 },
      { label: "Action compute", used: 150, projectedValue: 450, cost: 60 },
      { label: "Database I/O", used: 20, projectedValue: 60, cost: 2 },
      { label: "Data egress", used: 10, projectedValue: 30, cost: 0 },
      { label: "Search queries", used: 30_000, projectedValue: 90_000, cost: 4 },
      { label: "AI Gateway", used: 2, projectedValue: 6, cost: 6 },
      { label: "Database storage" },
      { label: "File storage" },
      { label: "Search storage" },
    ]);
    expect(Option.map(Option.fromUndefinedOr(billed.projectedCost), rounded)).toEqual(Option.some(82));
  });

  test("a figure Convex leaves out is unknown, and so is the total", () => {
    const { metrics, seedStatus } = usage();
    const answer = billingOf({ usage: { seedStatus, metrics: metrics.filter(({ metric }) => metric !== "actionComputeNodeJsGbHours") }, now });
    expect(Option.getOrThrow(Arr.findFirst(answer.lines, ({ label }) => label === "Action compute"))).toEqual({
      label: "Action compute",
      unit: "GB-hours",
      included: 250,
    });
    expect(answer).not.toHaveProperty("projectedCost");
  });

  test("the month's first instant carries nothing forward, and a year's last month ends in the next year", () => {
    expect(billingOf({ usage: usage(), now: Date.UTC(2026, 11, 1) })).toMatchObject({
      monthEndsAt: Date.UTC(2027, 0, 1),
      lines: [{ value: 10_000_000, projectedValue: 10_000_000 }, {}, {}, {}, {}, {}, {}, {}, {}, {}],
    });
  });

  test("a month Convex hasn't loaded whole says so", () => {
    expect(billingOf({ usage: usage({}, "partial"), now }).complete).toBe(false);
  });
});

test("snapshots re-evaluate owner authority, reject stale bindings and clear an expired billing month", async () => {
  const { t, a, owner } = await fixture();
  serve(() => emptyResponse(500));
  const named = { name: "org-a", sessionToken: "owner" };
  const billing = () => t.query(api.organizations.billingSnapshot, named);
  const workflows = () => t.query(api.organizations.workflowsSnapshot, named);
  expect(await maybe(billing())).toEqual(Option.none());
  expect(await maybe(workflows())).toEqual(Option.none());
  expect(await present(t.query(api.organizations.billingSnapshot, { ...named, sessionToken: "member" }))).toEqual({
    hosting: "managed",
    usage: { status: "ownersOnly" },
  });
  expect(await refusalOf(t.query(api.organizations.workflowsSnapshot, { ...named, sessionToken: "stranger" }))).toContain(NOT_A_MEMBER);

  const target = { url: SERVER, team: TEAM };
  const now = Date.now();
  const month = new Date(now);
  const monthStart = Date.UTC(month.getUTCFullYear(), month.getUTCMonth(), 1);
  const publish = (reading: FunctionArgs<typeof internal.organizationSnapshots.publish>["reading"]) =>
    t.mutation(internal.organizationSnapshots.publish, { reading });
  const measured = billingOf({ usage: { seedStatus: "complete", metrics: [{ metric: "functionCalls", unit: "calls", currentMonth: 0 }] }, now });
  await publish({ kind: "billing", organizationId: a, target, sampledAt: now, month: monthStart, value: measured });
  await publish({ kind: "workflows", organizationId: a, target, sampledAt: now, value: { status: "read", workflows: [] } });
  expect(await present(billing())).toEqual({ hosting: "managed", usage: measured });
  expect(Option.getOrThrow(Option.fromNullishOr(firstOf(measured.lines).value))).toBe(0);
  expect(Option.flatMapNullishOr(Arr.get(measured.lines, 1), (found) => found.value)).toEqual(Option.none());
  expect(await present(workflows())).toEqual({ status: "read", workflows: [] });

  await t.mutation(internal.organizationMemberships.set, { organizationId: a, accountId: owner, role: "member" });
  expect(await present(billing())).toEqual({ hosting: "managed", usage: { status: "ownersOnly" } });
  await t.mutation(internal.organizationMemberships.set, { organizationId: a, accountId: owner, role: "owner" });
  await t.run(async ({ db }) => {
    const row = await present(
      db
        .query("organizationSnapshots")
        .withIndex("by_organization", (q) => q.eq("organizationId", a))
        .unique(),
    );
    await db.patch(row._id, { billing: { ...Option.getOrThrow(Option.fromNullishOr(row.billing)), month: monthStart - 1 } });
  });
  expect(await present(billing())).toEqual({ hosting: "managed", usage: { status: "unavailable" } });
  await t.mutation(internal.organizationSnapshots.targets, { kind: "billing", team: TEAM });
  expect(await present(billing())).toEqual({ hosting: "managed", usage: { status: "unavailable" } });
  await t.run(({ db }) => db.patch(a, { convexServer: { hosting: "managed", team: TEAM, url: "https://replacement.example" } }));
  await publish({ kind: "workflows", organizationId: a, target, sampledAt: now + 5, value: { status: "unreadable" } });
  expect(await maybe(billing())).toEqual(Option.none());
  expect(await maybe(workflows())).toEqual(Option.none());
  await t.run(({ db }) => db.patch(a, { convexServer: { hosting: "selfHosted", url: "https://own.example" } }));
  expect(await present(billing())).toEqual({ hosting: "selfHosted" });
  expect(await present(workflows())).toEqual({ status: "unreadable" });
});
