import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { convexTest } from "convex-test";
import { Array as Arr, Effect, Option, Result } from "effect";
import { api, internal } from "../convex/_generated/api";
import crons from "../convex/crons";
import schema from "../convex/schema";
import { CONVEX_PRICES } from "../convex/model/convexPrices";
import { CONVEX_DASHBOARD_API_URL, readProjectStorage, storageWindow } from "../convex/model/convexStorageUsage";
import { billingOf, STORAGE_FIGURE_SHOWN_FOR_MS, withStorage } from "../convex/model/organizationBilling";
import { sha256Hex } from "../convex/model/tokens";
import { answerRequests, firstOf, present, rememberVariables } from "./support/calls";

/** Storage figures on the Billing page, read hourly from the usage endpoint Convex's dashboard uses (jive-sh/server#28). */

const TEAM = 551884;
const TEAM_TOKEN = "storage-team-token-never-leaked";
const PROJECT = 7;
const SERVER_A = "https://org-a.convex.cloud";
const SERVER_B = "https://org-b.convex.cloud";
const GB = 1024 ** 3;
/** Two minutes into a UTC hour: the window is 2026-12-24 to 2026-12-30. */
const NOW = Date.UTC(2026, 11, 31, 0, 2);
const DAY = (day: string) => Date.parse(`${day}T00:00:00Z`);

const QUERY = {
  database: "489b0f87-6b3a-4dfe-a327-f2965b5c2977",
  file: "72add9df-4ef2-47fe-9942-194dfbb72088",
  search: "87f2b0b2-024c-4c2a-bf81-8a3c0cab1b82",
};
const team = String(TEAM);
const project = String(PROJECT);
/** What Convex answers each storage query for `asked`, a project id. */
const ROWS_BY_QUERY: Readonly<Record<string, (asked: string) => unknown>> = {
  [QUERY.database]: (asked) => [
    [team, asked, "s16", "2026-12-29", "1000", "24"],
    [team, asked, "s16", "2026-12-30", String(GB), "0"],
    [team, asked, "s256", "2026-12-30", String(GB / 2), String(GB / 2)],
  ],
  [QUERY.file]: (asked) => [[team, asked, "2026-12-30", String(3 * GB)]],
  [QUERY.search]: (asked) => [[team, asked, "2026-12-29", "0", String(3 * GB)]],
};
function rowsFor(queryId: string, asked: string): unknown {
  return Option.match(Option.fromUndefinedOr(ROWS_BY_QUERY[queryId]), { onNone: () => [], onSome: (rows) => rows(asked) });
}
/** Project 7's storage asked for with the team token, as `organizationStorage:refresh` asks. */
const READ_INPUT = { apiUrl: CONVEX_DASHBOARD_API_URL, team: TEAM, project: PROJECT, token: TEAM_TOKEN, now: NOW };
const readStorage = () => Effect.runPromise(Effect.result(readProjectStorage(READ_INPUT)));

const modules = {
  "../convex/_generated/api.js": () => import("../convex/_generated/api.js"),
  "../convex/billing.ts": () => import("../convex/billing"),
  "../convex/organizationSnapshots.ts": () => import("../convex/organizationSnapshots"),
  "../convex/organizationStorage.ts": () => import("../convex/organizationStorage"),
  "../convex/organizations.ts": () => import("../convex/organizations"),
};

const restoreVariables = rememberVariables(["CONVEX_TEAM_ID", "CONVEX_TEAM_ACCESS_TOKEN", "CONVEX_MANAGEMENT_API_URL"]);
let restoreFetch = () => {};
beforeEach(() => setSystemTime(NOW));
afterEach(() => {
  restoreFetch();
  restoreVariables();
  setSystemTime();
});

interface DashboardRequest {
  readonly path: string;
  readonly query: Readonly<Record<string, string>>;
  readonly authorization: string;
  readonly client: string;
  readonly origin: string;
}

/**
 * Convex as Jive's team token sees it: the Management API finds each organization's project and production deployment, and
 * `dashboard` answers each usage query. Records every dashboard request.
 */
function serve(dashboard: (asked: { readonly queryId: string; readonly projectId: string }) => Response | Promise<Response>) {
  process.env["CONVEX_TEAM_ID"] = team;
  process.env["CONVEX_TEAM_ACCESS_TOKEN"] = TEAM_TOKEN;
  const requests: Array<DashboardRequest> = [];
  restoreFetch = answerRequests(async (request) => {
    const url = new URL(request.url);
    const projects: Readonly<Record<string, { readonly id: number; readonly url: string }>> = {
      "org-a": { id: PROJECT, url: SERVER_A },
      "org-b": { id: PROJECT + 1, url: SERVER_B },
    };
    const maybeSlug = Option.flatMapNullishOr(Option.fromNullOr(url.pathname.match(/^\/v1\/teams\/\d+\/projects\/([a-z0-9-]+)$/)), (match) => match[1]);
    if (Option.isSome(maybeSlug)) {
      const slug = maybeSlug.value;
      const maybeFound = Option.fromUndefinedOr(projects[slug]);
      return Option.match(maybeFound, { onNone: () => new Response("", { status: 404 }), onSome: ({ id }) => Response.json({ id, slug }) });
    }
    const maybeListed = Option.flatMapNullishOr(Option.fromNullOr(url.pathname.match(/^\/v1\/projects\/(\d+)\/list_deployments$/)), (match) => match[1]);
    if (Option.isSome(maybeListed)) {
      const maybeDeployment = Arr.findFirst(Object.values(projects), ({ id }) => String(id) === maybeListed.value);
      const listed = Option.match(maybeDeployment, {
        onNone: () => [],
        onSome: ({ url: deploymentUrl }) => [{ name: "happy-otter-123", deploymentType: "prod", deploymentUrl, kind: "cloud" }],
      });
      return Response.json(listed);
    }
    if (url.origin === "https://api.convex.dev" && url.pathname === `/api/dashboard/teams/${team}/usage/query`) {
      const query = Object.fromEntries(url.searchParams.entries());
      const header = (name: string) => Option.getOrElse(Option.fromNullOr(request.headers.get(name)), () => "");
      const param = (name: string) => Option.getOrElse(Option.fromNullOr(url.searchParams.get(name)), () => "");
      requests.push({ path: url.pathname, query, authorization: header("authorization"), client: header("convex-client"), origin: header("origin") });
      return await dashboard({ queryId: param("queryId"), projectId: param("projectId") });
    }
    return new Response("unexpected request", { status: 500 });
  });
  return requests;
}
const answerRows = ({ queryId, projectId }: { readonly queryId: string; readonly projectId: string }) => Response.json(rowsFor(queryId, projectId));

async function setUp() {
  const t = convexTest(schema, modules);
  const ownerHash = await sha256Hex("owner");
  const ids = await t.run(async (ctx) => {
    const ownerId = await ctx.db.insert("accounts", { username: "owner", webAuthnUserId: "owner", createdAt: NOW });
    await ctx.db.insert("sessions", { accountId: ownerId, tokenHash: ownerHash, origin: "browser", createdAt: NOW, expiresAt: NOW + 60_000 });
    const a = await ctx.db.insert("organizations", { name: "org-a", convexServer: { hosting: "managed", url: SERVER_A, team: TEAM } });
    const b = await ctx.db.insert("organizations", { name: "org-b", convexServer: { hosting: "managed", url: SERVER_B, team: TEAM } });
    for (const organizationId of [a, b]) await ctx.db.insert("organizationMemberships", { organizationId, accountId: ownerId, role: "owner" });
    return { a, b };
  });
  const targetA = { organizationId: ids.a, name: "org-a", target: { url: SERVER_A, team: TEAM } };
  const targetB = { organizationId: ids.b, name: "org-b", target: { url: SERVER_B, team: TEAM } };
  return { t, ...ids, targetA, targetB };
}
type Fixture = Awaited<ReturnType<typeof setUp>>;

const storageRows = (t: Fixture["t"]) => t.run((ctx) => ctx.db.query("organizationStorage").collect());
const accessRows = (t: Fixture["t"]) => t.run((ctx) => ctx.db.query("convexDashboardUsageAccess").collect());

/** Publishes this month's billing for org-a, as `organizationSnapshots:refresh` does: every figure Convex reports, all 0, so the total is known and is $0. */
async function publishBilling(fixture: Fixture) {
  const metrics = CONVEX_PRICES.prices.flatMap((price) => price.metrics.map((metric) => ({ metric, unit: price.unit, currentMonth: 0 })));
  const measured = billingOf({ usage: { seedStatus: "complete", metrics }, now: NOW });
  await fixture.t.mutation(internal.organizationSnapshots.publish, {
    reading: { kind: "billing", organizationId: fixture.a, target: fixture.targetA.target, sampledAt: NOW, month: Date.UTC(2026, 11, 1), value: measured },
  });
  return measured;
}
function storageLines<Line extends { readonly label: string }>(lines: ReadonlyArray<Line>): ReadonlyArray<Line> {
  return lines.filter(({ label }) => label.endsWith(" storage"));
}

/** Answers to the file storage query that aren't what Convex's dashboard reads. */
const SURPRISES = [
  { name: "a page that isn't JSON", body: "<html>sign in</html>" },
  { name: "an object in place of rows", body: JSON.stringify({ rows: [] }) },
  { name: "a row one cell short", body: JSON.stringify([[team, project, "2026-12-30"]]) },
  { name: "a size that isn't a number", body: JSON.stringify([[team, project, "2026-12-30", "12 MB"]]) },
  { name: "a size sent as a number", body: JSON.stringify([[team, project, "2026-12-30", 12]]) },
  { name: "a null size", body: `[["${team}", "${project}", "2026-12-30", null]]` },
  { name: "a negative size", body: JSON.stringify([[team, project, "2026-12-30", "-1"]]) },
  { name: "another project's row", body: JSON.stringify([[team, "8", "2026-12-30", "1"]]) },
  { name: "another team's row", body: JSON.stringify([["1", project, "2026-12-30", "1"]]) },
  { name: "today, which isn't complete", body: JSON.stringify([[team, project, "2026-12-31", "1"]]) },
  { name: "a day before the window", body: JSON.stringify([[team, project, "2026-12-23", "1"]]) },
];

describe("reading Convex's dashboard usage endpoint", () => {
  test("asks each storage query for the project's complete days with the dashboard's headers, and takes each kind's latest day", async () => {
    const requests = serve(answerRows);
    const read = await readStorage();
    expect(storageWindow(NOW)).toEqual({ from: "2026-12-24", to: "2026-12-30" });
    const expected = [QUERY.database, QUERY.file, QUERY.search].map((queryId) => ({
      path: `/api/dashboard/teams/${team}/usage/query`,
      query: { queryId, projectId: project, from: "2026-12-24", to: "2026-12-30" },
      authorization: `Bearer ${TEAM_TOKEN}`,
      client: "dashboard-0.0.0",
      origin: "https://dashboard.convex.dev",
    }));
    expect(requests).toEqual(expected);
    expect(Result.isSuccess(read) && read.success).toEqual({
      database: Option.some({ bytes: 2 * GB, measuredOn: DAY("2026-12-30") }),
      file: Option.some({ bytes: 3 * GB, measuredOn: DAY("2026-12-30") }),
      search: Option.some({ bytes: 3 * GB, measuredOn: DAY("2026-12-29") }),
    });
  });

  test("an empty file or search answer is 0 on the database's latest day, as Convex sends no row for none", async () => {
    serve((asked) => (asked.queryId === QUERY.database ? answerRows(asked) : Response.json([])));
    const read = await Effect.runPromise(readProjectStorage(READ_INPUT));
    expect(read).toEqual({
      database: Option.some({ bytes: 2 * GB, measuredOn: DAY("2026-12-30") }),
      file: Option.some({ bytes: 0, measuredOn: DAY("2026-12-30") }),
      search: Option.some({ bytes: 0, measuredOn: DAY("2026-12-30") }),
    });
  });

  test("with no database day, an empty answer is unknown and an answered kind keeps its figure", async () => {
    serve((asked) => (asked.queryId === QUERY.database ? Response.json([]) : answerRows(asked)));
    const read = await Effect.runPromise(readProjectStorage(READ_INPUT));
    expect(read.database).toEqual(Option.none());
    expect(read.file).toEqual(Option.some({ bytes: 3 * GB, measuredOn: DAY("2026-12-30") }));
    serve(() => Response.json([]));
    expect(await Effect.runPromise(readProjectStorage(READ_INPUT))).toEqual({ database: Option.none(), file: Option.none(), search: Option.none() });
  });

  test.each(SURPRISES)("$name fails the read without a figure", async ({ body }) => {
    serve((asked) => (asked.queryId === QUERY.file ? new Response(body, { status: 200 }) : answerRows(asked)));
    const read = await readStorage();
    expect(Result.isFailure(read) && read.failure._tag).toBe("DashboardUsageFailed");
    expect(JSON.stringify(read)).not.toContain(TEAM_TOKEN);
  });

  test("a refusal stops at the first query and names only the status", async () => {
    const requests = serve(() => new Response(`{"code":"Unauthenticated","token":"${TEAM_TOKEN}"}`, { status: 401 }));
    const read = await readStorage();
    expect(requests).toHaveLength(1);
    expect(Result.isFailure(read) && read.failure).toMatchObject({ _tag: "DashboardUsageRefused", status: 401 });
    expect(Result.isFailure(read) && read.failure.message).toBe("Convex's dashboard usage endpoint refused the request: HTTP 401");
  });

  test("an unreachable endpoint fails the read without repeating the request", async () => {
    process.env["CONVEX_TEAM_ACCESS_TOKEN"] = TEAM_TOKEN;
    restoreFetch = answerRequests(() => Promise.reject(new Error(`connect failed for Bearer ${TEAM_TOKEN}`)));
    const read = await readStorage();
    expect(Result.isFailure(read) && read.failure).toMatchObject({ _tag: "DashboardUsageFailed", reason: "unreachable" });
    expect(JSON.stringify(read)).not.toContain(TEAM_TOKEN);
  });
});

describe("organizationStorage:refresh", () => {
  test("records each organization's figures and that the token was accepted, and the Billing page shows them with the day measured", async () => {
    const fixture = await setUp();
    const { t, a, targetA } = fixture;
    serve(answerRows);
    const measured = await publishBilling(fixture);
    await t.action(internal.organizationStorage.refresh, { targets: [targetA] });

    expect(await storageRows(t)).toMatchObject([
      {
        organizationId: a,
        target: targetA.target,
        database: { bytes: 2 * GB, measuredOn: DAY("2026-12-30") },
        file: { bytes: 3 * GB, measuredOn: DAY("2026-12-30") },
        search: { bytes: 3 * GB, measuredOn: DAY("2026-12-29") },
      },
    ]);
    expect((await accessRows(t)).map(({ checkedAt, outcome }) => ({ checkedAt, outcome }))).toEqual([{ checkedAt: NOW, outcome: { status: "accepted" } }]);

    const expectedLines = [
      { label: "Database storage", unit: "GB", included: 50, value: 2, projectedValue: 2, projectedCost: 0, measuredOn: DAY("2026-12-30") },
      { label: "File storage", unit: "GB", included: 100, value: 3, projectedValue: 3, projectedCost: 0, measuredOn: DAY("2026-12-30") },
      { label: "Search storage", unit: "GB", included: 1, value: 3, projectedValue: 3, projectedCost: 1, measuredOn: DAY("2026-12-29") },
    ];
    const summary = await t.query(api.billing.organization, { sessionToken: "owner", name: "org-a" });
    if (summary.hosting !== "managed" || summary.usage.status !== "measured") throw new Error(`no measured usage: ${JSON.stringify(summary)}`);
    expect(storageLines(summary.usage.lines)).toEqual(expectedLines);
    // Storage's cost joins the month's total: 2 GB of search storage past the 1 GB included, at $0.50 a GB.
    expect(Option.fromUndefinedOr(measured.projectedCost)).toEqual(Option.some(0));
    expect(Option.fromUndefinedOr(summary.usage.projectedCost)).toEqual(Option.some(1));
    expect(JSON.stringify(summary)).not.toContain(TEAM_TOKEN);

    const snapshot = await present(t.query(api.organizations.billingSnapshot, { sessionToken: "owner", name: "org-a" }));
    if (snapshot.hosting !== "managed" || snapshot.usage.status !== "measured") throw new Error(`no measured snapshot: ${JSON.stringify(snapshot)}`);
    expect(storageLines(snapshot.usage.lines)).toEqual(expectedLines);
    expect(Option.fromUndefinedOr(snapshot.usage.projectedCost)).toEqual(Option.some(1));
  });

  test("a refusal is recorded with its status, ends the read for every organization, and leaves storage unknown", async () => {
    const fixture = await setUp();
    const { t, targetA, targetB } = fixture;
    const requests = serve(() => new Response("forbidden", { status: 403 }));
    await publishBilling(fixture);
    await t.action(internal.organizationStorage.refresh, { targets: [targetA, targetB] });

    expect(requests).toHaveLength(1);
    expect(await storageRows(t)).toEqual([]);
    const access = await accessRows(t);
    expect(access.map(({ outcome }) => outcome)).toEqual([{ status: "refused", httpStatus: 403 }]);
    expect(JSON.stringify(access)).not.toContain(TEAM_TOKEN);
    const summary = await t.query(api.billing.organization, { sessionToken: "owner", name: "org-a" });
    if (summary.hosting !== "managed" || summary.usage.status !== "measured") throw new Error(`no measured usage: ${JSON.stringify(summary)}`);
    expect(storageLines(summary.usage.lines)).toEqual([
      { label: "Database storage", unit: "GB", included: 50 },
      { label: "File storage", unit: "GB", included: 100 },
      { label: "Search storage", unit: "GB", included: 1 },
    ]);
    expect(Option.fromUndefinedOr(summary.usage.projectedCost)).toEqual(Option.some(0));
  });

  test("an answer in an unexpected shape is recorded as failed with Jive's reason, and the other organizations are still read", async () => {
    const fixture = await setUp();
    const { t, b, targetA, targetB } = fixture;
    serve((asked) => (asked.projectId === project ? new Response("<html></html>") : answerRows(asked)));
    await t.action(internal.organizationStorage.refresh, { targets: [targetA, targetB] });
    expect((await storageRows(t)).map(({ organizationId }) => organizationId)).toEqual([b]);
    expect((await accessRows(t)).map(({ outcome }) => outcome)).toEqual([{ status: "failed", reason: "the database storage answer is not JSON" }]);
  });

  test("an organization whose project or production deployment isn't the recorded one is skipped, and nothing is asked of the dashboard", async () => {
    const fixture = await setUp();
    const { t, targetA } = fixture;
    const requests = serve(answerRows);
    await t.action(internal.organizationStorage.refresh, {
      targets: [
        { ...targetA, name: "org-missing" },
        { ...targetA, target: { url: "https://moved.convex.cloud", team: TEAM } },
        { ...targetA, name: "jive-server" },
        { ...targetA, target: { url: SERVER_A, team: TEAM + 1 } },
      ],
    });
    expect(requests).toEqual([]);
    expect(await storageRows(t)).toEqual([]);
    expect(await accessRows(t)).toEqual([]);
  });

  test("figures read from a server the organization has since left are neither recorded nor shown", async () => {
    const fixture = await setUp();
    const { t, a, targetA } = fixture;
    serve(answerRows);
    await t.action(internal.organizationStorage.refresh, { targets: [targetA] });
    await t.run((ctx) => ctx.db.patch(a, { convexServer: { hosting: "managed", url: "https://replacement.convex.cloud", team: TEAM } }));
    await t.mutation(internal.organizationStorage.record, { organizationId: a, target: targetA.target, storage: { file: { bytes: 1, measuredOn: NOW } } });
    expect(Option.fromUndefinedOr(firstOf(await storageRows(t)).file)).toEqual(Option.some({ bytes: 3 * GB, measuredOn: DAY("2026-12-30") }));
    await t.run((ctx) => ctx.db.patch(a, { convexServer: { hosting: "managed", url: SERVER_A, team: TEAM } }));
    await t.mutation(internal.organizationStorage.record, { organizationId: a, target: targetA.target, storage: { file: { bytes: 1, measuredOn: NOW } } });
    // A kind missing from a new read is removed, not kept from the last one.
    expect(firstOf(await storageRows(t))).toMatchObject({ file: { bytes: 1, measuredOn: NOW } });
    expect(firstOf(await storageRows(t))).not.toHaveProperty("database");
  });
});

describe("the hourly read", () => {
  test("billing is refreshed every hour at minute 2, which reads storage, and rolled over at 00:00 UTC on the 1st, which doesn't", () => {
    expect(Object.values(crons.crons).filter((job) => job.name === "organizationSnapshots:refresh")).toEqual([
      { name: "organizationSnapshots:refresh", args: [{ readsStorage: true }], schedule: { type: "hourly", minuteUTC: 2 } },
      { name: "organizationSnapshots:refresh", args: [{ readsStorage: false }], schedule: { type: "monthly", day: 1, hourUTC: 0, minuteUTC: 0 } },
    ]);
  });

  test("a billing refresh that reads storage starts the storage read with every managed organization's name, at any minute, and one that doesn't, doesn't", async () => {
    const fixture = await setUp();
    const { t, a, b } = fixture;
    const requests = serve(answerRows);
    const scheduled = () => t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect());

    setSystemTime(NOW);
    await t.action(internal.organizationSnapshots.refresh, { readsStorage: false });
    expect(await scheduled()).toEqual([]);

    setSystemTime(Date.UTC(2026, 11, 31, 0, 30));
    await t.action(internal.organizationSnapshots.refresh, { readsStorage: true });
    const jobs = await scheduled();
    expect(jobs).toHaveLength(1);
    expect(firstOf(jobs).args).toEqual([
      {
        targets: [
          { organizationId: a, name: "org-a", target: { url: SERVER_A, team: TEAM } },
          { organizationId: b, name: "org-b", target: { url: SERVER_B, team: TEAM } },
        ],
      },
    ]);
    await t.finishAllScheduledFunctions(() => {});
    expect((await storageRows(t)).map(({ organizationId }) => organizationId)).toEqual([a, b]);
    expect(requests).toHaveLength(6);
  });
});

describe("the storage lines", () => {
  const measured = billingOf({ usage: { seedStatus: "complete", metrics: [] }, now: NOW });
  const figure = (measuredOn: number) => ({ bytes: 60 * GB, measuredOn });
  const databaseOnly = (measuredOn: number) => Option.some({ database: Option.some(figure(measuredOn)), file: Option.none(), search: Option.none() });

  test("a figure older than three days is unknown, and one inside them is shown with its cost", () => {
    const stale = withStorage(measured, { maybeStorage: databaseOnly(NOW - STORAGE_FIGURE_SHOWN_FOR_MS - 1), now: NOW });
    const fresh = withStorage(measured, { maybeStorage: databaseOnly(NOW - STORAGE_FIGURE_SHOWN_FOR_MS), now: NOW });
    expect(stale).toEqual(measured);
    const expectedLine = {
      label: "Database storage",
      unit: "GB",
      included: 50,
      value: 60,
      projectedValue: 60,
      projectedCost: 2,
      measuredOn: NOW - STORAGE_FIGURE_SHOWN_FOR_MS,
    };
    expect(Arr.findFirst(fresh.lines, ({ label }) => label === "Database storage")).toEqual(Option.some(expectedLine));
  });

  test("no figures leave the billing exactly as read, and an unknown total stays unknown", () => {
    expect(withStorage(measured, { maybeStorage: Option.none(), now: NOW })).toEqual(measured);
    expect(measured).not.toHaveProperty("projectedCost");
    expect(withStorage(measured, { maybeStorage: databaseOnly(NOW), now: NOW })).not.toHaveProperty("projectedCost");
  });
});
