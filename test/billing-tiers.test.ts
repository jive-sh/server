import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { internalActionGeneric, makeFunctionReference } from "convex/server";
import { v } from "convex/values";
import { convexTest } from "convex-test";
import { Effect, Option, Result, Schema } from "effect";
import { api, internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import crons from "../convex/crons";
import schema from "../convex/schema";
import {
  BILLING_TIERS,
  BILLING_TIER_IDS,
  DEFAULT_BILLING_TIER,
  PRECONFIGURED_ORGANIZATION_TIERS,
  WARNING_THRESHOLD_RATIO,
  billingTierById,
  effectiveBillingTier,
} from "../convex/model/billingTiers";
import { CONVEX_PRICES } from "../convex/model/convexPrices";
import {
  CONVEX_METRIC_BY_KEY,
  CONVEX_USAGE_LIMIT_METRICS,
  desiredUsageLimits,
  syncDeploymentUsageLimits,
  type ConvexUsageLimit,
} from "../convex/model/convexUsageLimits";
import { billingOf } from "../convex/model/organizationBilling";
import { sha256Hex } from "../convex/model/tokens";
import { answerRequests, firstOf, matched, nthOf, present, rememberVariables } from "./support/calls";

const TEAM = 551884;
const TEAM_TOKEN = "secret-team-token-never-leaked";
const DEPLOYMENT_A = "https://org-a.convex.cloud";
const DEPLOYMENT_JIVE = "https://jive-sh.convex.cloud";

const modules = {
  "../convex/_generated/api.js": () => import("../convex/_generated/api.js"),
  "../convex/billing.ts": () => import("../convex/billing"),
  "../convex/organizationSnapshots.ts": () => import("../convex/organizationSnapshots"),
  "../convex/organizations.ts": () => import("../convex/organizations"),
};

const restoreVariables = rememberVariables(["CONVEX_TEAM_ID", "CONVEX_TEAM_ACCESS_TOKEN"]);
let restoreFetch = () => {};
afterEach(() => {
  restoreFetch();
  restoreVariables();
  setSystemTime();
});

const decodeBody = Schema.decodeUnknownSync(
  Schema.Struct({
    metric: Schema.Literals(CONVEX_USAGE_LIMIT_METRICS),
    window: Schema.Literals(["day", "month"]),
    limitType: Schema.Literals(["warning", "disable"]),
    limit: Schema.Number,
    enabled: Schema.Boolean,
  }),
);

interface RecordedRequest {
  readonly method: string;
  readonly url: string;
  readonly authorization: string;
  readonly maybeBody: Option.Option<unknown>;
}

/**
 * Stateful in-memory fake for Convex's Deployment Usage Limits API (`/api/v1/*_usage_limit*`). `conditions.unreachable`
 * makes every request fail as a network error; a deployment in `conditions.refusing` refuses every disable limit it is
 * asked to create or set, as Convex does while the month's usage is already above it (the body's shape is illustrative).
 */
function fakeConvexUsageLimitsApi(initial: Readonly<Record<string, Array<ConvexUsageLimit>>> = {}) {
  process.env["CONVEX_TEAM_ID"] = String(TEAM);
  process.env["CONVEX_TEAM_ACCESS_TOKEN"] = TEAM_TOKEN;
  const store = new Map<string, Array<ConvexUsageLimit>>(Object.entries(initial).map(([origin, rules]) => [origin, rules.map((rule) => ({ ...rule }))]));
  const requests: Array<RecordedRequest> = [];
  const conditions = { unreachable: false, refusing: new Set<string>() };
  let nextId = 1;
  const refusal = () => Response.json({ code: "UsageLimitBelowCurrentUsage", message: "The limit is below this month's current usage." }, { status: 400 });

  restoreFetch = answerRequests(async (request) => {
    if (conditions.unreachable) throw new TypeError("socket closed");
    const parsed = new URL(request.url);
    const origin = parsed.origin;
    const authorization = Option.getOrThrow(Option.fromNullOr(request.headers.get("authorization")));
    const rawBody = request.method === "POST" ? await request.text() : "";
    const maybeBody: Option.Option<unknown> = rawBody.length > 0 ? Option.some(JSON.parse(rawBody)) : Option.none();
    requests.push({ method: request.method, url: request.url, authorization, maybeBody });

    if (authorization !== `Convex ${TEAM_TOKEN}`) return new Response("unauthorized", { status: 401 });

    const rules = Option.getOrElse(Option.fromUndefinedOr(store.get(origin)), () => {
      const created: Array<ConvexUsageLimit> = [];
      store.set(origin, created);
      return created;
    });

    if (request.method === "GET" && parsed.pathname === "/api/v1/list_usage_limits") {
      return Response.json({ usageLimits: rules });
    }
    if (request.method === "POST" && parsed.pathname === "/api/v1/create_usage_limit") {
      const input = decodeBody(Option.getOrThrow(maybeBody));
      if (conditions.refusing.has(origin) && input.limitType === "disable") return refusal();
      const created: ConvexUsageLimit = { id: `limit-${nextId++}`, ...input };
      rules.push(created);
      return Response.json({ usageLimit: created });
    }
    const maybeUpdate = matched(parsed.pathname, /^\/api\/v1\/update_usage_limit\/([^/]+)$/);
    if (request.method === "POST" && Option.isSome(maybeUpdate)) {
      const id = decodeURIComponent(firstOf(maybeUpdate.value));
      const index = rules.findIndex((rule) => rule.id === id);
      if (index < 0) return new Response("not found", { status: 404 });
      const input = decodeBody(Option.getOrThrow(maybeBody));
      if (conditions.refusing.has(origin) && input.limitType === "disable") return refusal();
      const updated: ConvexUsageLimit = { id, ...input };
      rules[index] = updated;
      return Response.json({ usageLimit: updated });
    }
    const maybeDelete = matched(parsed.pathname, /^\/api\/v1\/delete_usage_limit\/([^/]+)$/);
    if (request.method === "POST" && Option.isSome(maybeDelete)) {
      const id = decodeURIComponent(firstOf(maybeDelete.value));
      const index = rules.findIndex((rule) => rule.id === id);
      if (index < 0) return new Response("not found", { status: 404 });
      rules.splice(index, 1);
      return new Response("", { status: 200 });
    }
    return new Response("not found", { status: 404 });
  });

  return { store, requests, conditions };
}

describe("billing tier definitions", () => {
  test("defines Free, Pro, and Scale with integer 80% warning and 100% disable monthly limits aligned with CONVEX_PRICES", () => {
    expect(BILLING_TIER_IDS).toEqual(["free", "pro", "scale"]);
    expect(DEFAULT_BILLING_TIER).toBe("free");
    expect(Option.fromUndefinedOr(PRECONFIGURED_ORGANIZATION_TIERS["jive-sh"])).toEqual(Option.some("pro"));
    expect(WARNING_THRESHOLD_RATIO).toBe(0.8);

    const priceLabels = new Set(CONVEX_PRICES.prices.map(({ label }) => label));
    for (const tier of BILLING_TIERS) {
      expect(tier.limits).toHaveLength(4);
      for (const limit of tier.limits) {
        expect(priceLabels.has(limit.label)).toBe(true);
        expect(limit.window).toBe("month");
        expect(Number.isInteger(limit.warning)).toBe(true);
        expect(Number.isInteger(limit.disable)).toBe(true);
        expect(limit.warning).toBe(Math.round(limit.disable * 0.8));
      }
    }

    expect(billingTierById("free").limits.map(({ key, warning, disable }) => ({ key, warning, disable }))).toEqual([
      { key: "database-io", warning: 4, disable: 5 },
      { key: "function-calls", warning: 1_600_000, disable: 2_000_000 },
      { key: "data-egress", warning: 4, disable: 5 },
      { key: "query-mutation-compute", warning: 20, disable: 25 },
    ]);
    expect(billingTierById("pro").limits.map(({ key, warning, disable }) => ({ key, warning, disable }))).toEqual([
      { key: "database-io", warning: 12, disable: 15 },
      { key: "function-calls", warning: 6_400_000, disable: 8_000_000 },
      { key: "data-egress", warning: 12, disable: 15 },
      { key: "query-mutation-compute", warning: 64, disable: 80 },
    ]);
    expect(billingTierById("scale").limits.map(({ key, warning, disable }) => ({ key, warning, disable }))).toEqual([
      { key: "database-io", warning: 40, disable: 50 },
      { key: "function-calls", warning: 20_000_000, disable: 25_000_000 },
      { key: "data-egress", warning: 40, disable: 50 },
      { key: "query-mutation-compute", warning: 200, disable: 250 },
    ]);
  });

  test("resolves effective tier from stored tier, preconfigured defaults, or Free", () => {
    expect(effectiveBillingTier({ name: "jive-sh", maybeBillingTier: Option.none() })).toBe("pro");
    expect(effectiveBillingTier({ name: "jive-sh", maybeBillingTier: Option.some("scale") })).toBe("scale");
    expect(effectiveBillingTier({ name: "acme", maybeBillingTier: Option.none() })).toBe("free");
    expect(effectiveBillingTier({ name: "acme", maybeBillingTier: Option.some("pro") })).toBe("pro");
  });
});

describe("Convex Deployment Usage Limits API sync", () => {
  test("creates all 8 monthly limits, is idempotent on re-run, updates on tier change, removes duplicates, and keeps unrelated rules", async () => {
    const unrelated: ConvexUsageLimit = {
      id: "custom-ai",
      metric: "aiGatewayCostDollars",
      window: "day",
      limitType: "disable",
      limit: 10,
      enabled: true,
    };
    const fake = fakeConvexUsageLimitsApi({ [DEPLOYMENT_A]: [unrelated] });

    const first = await Effect.runPromise(syncDeploymentUsageLimits({ deploymentUrl: DEPLOYMENT_A, token: TEAM_TOKEN, tier: billingTierById("free") }));
    expect(first).toEqual({ created: 8, updated: 0, deleted: 0, unchanged: 0, appliedCount: 8 });
    expect(firstOf(fake.requests)).toEqual({
      method: "GET",
      url: `${DEPLOYMENT_A}/api/v1/list_usage_limits`,
      authorization: `Convex ${TEAM_TOKEN}`,
      maybeBody: Option.none(),
    });
    const rulesFor = (url: string) => Option.getOrThrow(Option.fromUndefinedOr(fake.store.get(url)));
    expect(rulesFor(DEPLOYMENT_A)).toHaveLength(9);

    const desiredFree = desiredUsageLimits(billingTierById("free"));
    for (const expected of desiredFree) {
      expect(rulesFor(DEPLOYMENT_A)).toContainEqual(expect.objectContaining(expected));
    }
    expect(rulesFor(DEPLOYMENT_A)).toContainEqual(unrelated);

    // Second run with no changes makes zero write calls.
    fake.requests.length = 0;
    const second = await Effect.runPromise(syncDeploymentUsageLimits({ deploymentUrl: DEPLOYMENT_A, token: TEAM_TOKEN, tier: billingTierById("free") }));
    expect(second).toEqual({ created: 0, updated: 0, deleted: 0, unchanged: 8, appliedCount: 8 });
    expect(fake.requests).toHaveLength(1);
    expect(firstOf(fake.requests).method).toBe("GET");

    // Inject a duplicate rule and upgrade to Pro -> updates 8, deletes 1 duplicate, preserves unrelated custom rule.
    Option.getOrThrow(Option.fromUndefinedOr(fake.store.get(DEPLOYMENT_A))).push({
      id: "dup-db-io",
      metric: CONVEX_METRIC_BY_KEY["database-io"],
      window: "month",
      limitType: "disable",
      limit: 999,
      enabled: true,
    });
    const upgraded = await Effect.runPromise(syncDeploymentUsageLimits({ deploymentUrl: DEPLOYMENT_A, token: TEAM_TOKEN, tier: billingTierById("pro") }));
    expect(upgraded).toEqual({ created: 0, updated: 8, deleted: 1, unchanged: 0, appliedCount: 8 });
    for (const expected of desiredUsageLimits(billingTierById("pro"))) {
      expect(rulesFor(DEPLOYMENT_A)).toContainEqual(expect.objectContaining(expected));
    }
    expect(rulesFor(DEPLOYMENT_A)).toContainEqual(unrelated);
  });

  test("surfaces typed Effect errors without leaking the team token", async () => {
    restoreFetch = answerRequests(() => new Response("rate limited", { status: 429 }));
    const httpFail = await Effect.runPromise(
      Effect.result(syncDeploymentUsageLimits({ deploymentUrl: DEPLOYMENT_A, token: TEAM_TOKEN, tier: billingTierById("free") })),
    );
    expect(Result.isFailure(httpFail)).toBe(true);
    if (Result.isFailure(httpFail)) {
      expect(httpFail.failure._tag).toBe("UsageLimitsHttpError");
      expect(httpFail.failure.message).toContain("HTTP 429");
      expect(httpFail.failure.message).not.toContain(TEAM_TOKEN);
    }

    restoreFetch = answerRequests(() => Response.json({ unexpected: true }));
    const decodeFail = await Effect.runPromise(
      Effect.result(syncDeploymentUsageLimits({ deploymentUrl: DEPLOYMENT_A, token: TEAM_TOKEN, tier: billingTierById("free") })),
    );
    expect(Result.isFailure(decodeFail)).toBe(true);
    if (Result.isFailure(decodeFail)) {
      expect(decodeFail.failure._tag).toBe("UsageLimitsDecodeError");
      expect(decodeFail.failure.message).not.toContain(TEAM_TOKEN);
    }

    restoreFetch = answerRequests(() => Promise.reject(new TypeError("socket closed")));
    const networkFail = await Effect.runPromise(
      Effect.result(syncDeploymentUsageLimits({ deploymentUrl: DEPLOYMENT_A, token: TEAM_TOKEN, tier: billingTierById("free") })),
    );
    expect(Result.isFailure(networkFail)).toBe(true);
    if (Result.isFailure(networkFail)) {
      expect(networkFail.failure._tag).toBe("UsageLimitsNetworkError");
      expect(networkFail.failure.message).not.toContain(TEAM_TOKEN);
    }
  });
});

describe("billing:organization and tier sync actions", () => {
  async function setUp(functions: Readonly<Record<string, () => Promise<unknown>>> = modules) {
    const t = convexTest(schema, functions);
    const now = Date.now();
    const accounts = ["owner", "member", "stranger"] as const;
    const hashes = await Promise.all(accounts.map(sha256Hex));
    const ids = await t.run(async (ctx) => {
      const accountIds = await Promise.all(
        accounts.map(async (username, index) => {
          const accountId = await ctx.db.insert("accounts", { username, webAuthnUserId: username, createdAt: now });
          await ctx.db.insert("sessions", {
            accountId,
            tokenHash: nthOf(hashes, index),
            origin: "browser",
            createdAt: now,
            expiresAt: now + 60_000,
          });
          return accountId;
        }),
      );
      const ownerId = firstOf(accountIds);
      const memberId = nthOf(accountIds, 1);
      const orgA = await ctx.db.insert("organizations", {
        name: "org-a",
        convexServer: { hosting: "managed", url: DEPLOYMENT_A, team: TEAM },
      });
      const orgJive = await ctx.db.insert("organizations", {
        name: "jive-sh",
        convexServer: { hosting: "managed", url: DEPLOYMENT_JIVE, team: TEAM },
      });
      const orgSelf = await ctx.db.insert("organizations", {
        name: "self-org",
        convexServer: { hosting: "selfHosted", url: "https://self.example" },
      });
      const orgNone = await ctx.db.insert("organizations", { name: "bare-org" });
      for (const organizationId of [orgA, orgJive, orgSelf, orgNone]) {
        await ctx.db.insert("organizationMemberships", { organizationId, accountId: ownerId, role: "owner" });
      }
      await ctx.db.insert("organizationMemberships", { organizationId: orgA, accountId: memberId, role: "member" });
      return { orgA, orgJive, orgSelf, orgNone };
    });
    return { t, ...ids };
  }

  test("returns active tier, all tier definitions, sync state, and usage metrics without leaking raw Convex metric names", async () => {
    const { t, orgA } = await setUp();
    const fake = fakeConvexUsageLimitsApi();

    expect(await t.query(api.billing.organization, { sessionToken: "owner", name: "bare-org" })).toEqual({ hosting: "none" });
    expect(await t.query(api.billing.organization, { sessionToken: "owner", name: "self-org" })).toEqual({ hosting: "selfHosted" });
    await expect(t.query(api.billing.organization, { sessionToken: "stranger", name: "org-a" })).rejects.toThrow();
    await expect(t.query(api.billing.organization, { sessionToken: "nobody", name: "org-a" })).rejects.toThrow();

    // Before first usage sample and before limits sync.
    const initial = await t.query(api.billing.organization, { sessionToken: "owner", name: "org-a" });
    expect(initial).toMatchObject({
      hosting: "managed",
      tier: "free",
      limitsSync: { status: "pending" },
      usage: { status: "loading" },
    });
    expect(initial.hosting === "managed" ? initial.tiers.map((tier) => tier.id) : []).toEqual(["free", "pro", "scale"]);

    // Non-owner member sees tier and tier limits, but ownersOnly for usage.
    const memberView = await t.query(api.billing.organization, { sessionToken: "member", name: "org-a" });
    expect(memberView).toMatchObject({
      hosting: "managed",
      tier: "free",
      limitsSync: { status: "pending" },
      usage: { status: "ownersOnly" },
    });

    // Publish a current-month billing snapshot and sync limits.
    const now = Date.now();
    const date = new Date(now);
    const month = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1);
    const measured = billingOf({
      usage: {
        seedStatus: "complete",
        metrics: [
          { metric: "databaseIoGb", unit: "GB", currentMonth: 4.2 },
          { metric: "functionCalls", unit: "calls", currentMonth: 1_250_000 },
          { metric: "dataEgressGb", unit: "GB", currentMonth: 1.5 },
          { metric: "queryMutationComputeGbHours", unit: "GB-hours", currentMonth: 26 },
        ],
      },
      now,
    });
    await t.mutation(internal.organizationSnapshots.publish, {
      reading: { kind: "billing", organizationId: orgA, target: { url: DEPLOYMENT_A, team: TEAM }, sampledAt: now, month, value: measured },
    });

    const synced = await t.action(internal.billing.syncOrganizationLimits, { organizationId: orgA });
    expect(synced).toEqual({ status: "synced", tier: "free", created: 8, updated: 0, deleted: 0, unchanged: 0 });
    const rulesFor = (url: string) => Option.getOrThrow(Option.fromUndefinedOr(fake.store.get(url)));
    expect(rulesFor(DEPLOYMENT_A)).toHaveLength(8);

    const summary = await t.query(api.billing.organization, { sessionToken: "owner", name: "org-a" });
    expect(summary.hosting).toBe("managed");
    if (summary.hosting === "managed") {
      expect(summary.tier).toBe("free");
      expect(summary.limitsSync.status).toBe("synced");
      expect(summary.usage.status).toBe("measured");
      if (summary.usage.status === "measured") {
        expect(summary.usage.metrics).toEqual([
          { key: "database-io", label: "Database I/O", unit: "GB", used: 4.2, warning: 4, limit: 5 },
          { key: "function-calls", label: "Function calls", unit: "calls", used: 1_250_000, warning: 1_600_000, limit: 2_000_000 },
          { key: "data-egress", label: "Data egress", unit: "GB", used: 1.5, warning: 4, limit: 5 },
          { key: "query-mutation-compute", label: "Query and mutation compute", unit: "GB-hours", used: 26, warning: 20, limit: 25 },
        ]);
      }
    }
    expect(JSON.stringify(summary)).not.toMatch(/[a-z]+(Gb|Calls|Dollars)\b/);
    expect(JSON.stringify(summary)).not.toContain(TEAM_TOKEN);
  });

  test("setOrganizationTier updates tier, syncAllOrganizationLimits syncs jive-sh to Pro and org-a to updated tier, and failures are recorded cleanly", async () => {
    const { t, orgA, orgJive } = await setUp();
    const fake = fakeConvexUsageLimitsApi();

    // Sync all initially: jive-sh preconfigured as Pro, org-a defaults to Free.
    const all = await t.action(internal.billing.syncAllOrganizationLimits, {});
    expect(all).toEqual({ synced: 2, failed: 0, skipped: false });
    const rulesFor = (url: string) => Option.getOrThrow(Option.fromUndefinedOr(fake.store.get(url)));
    expect(rulesFor(DEPLOYMENT_JIVE)).toContainEqual(
      expect.objectContaining({ metric: "databaseIoGb", limitType: "disable", limit: 15, window: "month", enabled: true }),
    );
    expect(rulesFor(DEPLOYMENT_A)).toContainEqual(
      expect.objectContaining({ metric: "databaseIoGb", limitType: "disable", limit: 5, window: "month", enabled: true }),
    );
    expect(Option.fromUndefinedOr((await present(t.run((ctx) => ctx.db.get(orgJive)))).billingTier)).toEqual(Option.some("pro"));

    // Promote org-a to Scale -> sync state becomes pending until sync runs.
    const changed = await t.mutation(internal.billing.setOrganizationTier, { organizationName: "org-a", tier: "scale" });
    expect(changed).toEqual({ organizationId: orgA, tier: "scale", syncScheduled: true });
    const pendingView = await t.query(api.billing.organization, { sessionToken: "owner", name: "org-a" });
    expect(pendingView).toMatchObject({ hosting: "managed", tier: "scale", limitsSync: { status: "pending" } });

    const resynced = await t.action(internal.billing.syncOrganizationLimits, { organizationId: orgA });
    expect(resynced).toEqual({ status: "synced", tier: "scale", created: 0, updated: 8, deleted: 0, unchanged: 0 });
    expect(rulesFor(DEPLOYMENT_A)).toContainEqual(
      expect.objectContaining({ metric: "databaseIoGb", limitType: "disable", limit: 50, window: "month", enabled: true }),
    );

    // Failure records failed sync state without leaking token.
    restoreFetch = answerRequests(() => new Response("upstream failure", { status: 503 }));
    const failed = await t.action(internal.billing.syncOrganizationLimits, { organizationId: orgA });
    expect(failed.status).toBe("failed");
    const failedView = await t.query(api.billing.organization, { sessionToken: "owner", name: "org-a" });
    expect(failedView).toMatchObject({ hosting: "managed", tier: "scale", limitsSync: { status: "failed" } });
    expect(JSON.stringify(failedView)).not.toContain(TEAM_TOKEN);
  });

  describe("the hourly usage-limit run (convex/crons.ts)", () => {
    const SYNC_ALL = "billing:syncAllOrganizationLimits";
    const scheduledSyncs = () => Object.values(crons.crons).filter((job) => job.name === SYNC_ALL);
    /** Runs the function the cron runs, with the arguments the first test checks it passes (`{}`). */
    const runHourly = (t: Awaited<ReturnType<typeof setUp>>["t"]) => {
      const job = firstOf(scheduledSyncs());
      return t.action(makeFunctionReference<"action", Record<string, never>, { synced: number; failed: number; skipped: boolean }>(job.name), {});
    };
    const storedSyncOf = async (t: Awaited<ReturnType<typeof setUp>>["t"], organizationId: Id<"organizations">) =>
      Option.fromUndefinedOr((await present(t.run((ctx) => ctx.db.get(organizationId)))).usageLimitsSync);
    const at = (iso: string) => {
      setSystemTime(new Date(iso));
      return Date.parse(iso);
    };

    test("syncs every managed organization's limits every hour at minute 5, so a month's first run is 00:05 UTC on the 1st", () => {
      expect(scheduledSyncs()).toEqual([{ name: SYNC_ALL, args: [{}], schedule: { type: "hourly", minuteUTC: 5 } }]);
    });

    test("a limit Convex refused in December, and still refuses just after midnight, is applied by the next hourly run while other organizations stay synced", async () => {
      at("2026-12-28T15:00:00Z");
      const { t, orgA, orgJive } = await setUp();
      const fake = fakeConvexUsageLimitsApi();
      fake.conditions.refusing.add(DEPLOYMENT_JIVE);
      const rulesFor = (url: string) => Option.getOrThrow(Option.fromUndefinedOr(fake.store.get(url)));

      // The deploy on 28 Dec: Convex refuses jive-sh's 15 GB shutoff, org-a gets its limits.
      expect(await t.action(internal.billing.syncAllOrganizationLimits, {})).toEqual({ synced: 1, failed: 1, skipped: false });
      const refusedView = await t.query(api.billing.organization, { sessionToken: "owner", name: "jive-sh" });
      expect(refusedView).toMatchObject({ hosting: "managed", tier: "pro", limitsSync: { status: "failed", attemptedAt: Date.parse("2026-12-28T15:00:00Z") } });
      expect(JSON.stringify(refusedView)).toContain("UsageLimitBelowCurrentUsage");

      // 00:05 UTC on 1 Jan: Convex hasn't reset its count yet and still refuses; the owner sees the new attempt.
      const justAfterMidnight = at("2027-01-01T00:05:00Z");
      expect(await runHourly(t)).toEqual({ synced: 1, failed: 1, skipped: false });
      expect(await storedSyncOf(t, orgJive)).toEqual(Option.some(expect.objectContaining({ status: "failed", attemptedAt: justAfterMidnight })));
      expect(rulesFor(DEPLOYMENT_JIVE)).not.toContainEqual(expect.objectContaining({ metric: "databaseIoGb", limitType: "disable" }));

      // 01:05 UTC: Convex has reset and accepts it.
      fake.conditions.refusing.delete(DEPLOYMENT_JIVE);
      const nextHour = at("2027-01-01T01:05:00Z");
      expect(await runHourly(t)).toEqual({ synced: 2, failed: 0, skipped: false });
      expect(rulesFor(DEPLOYMENT_JIVE)).toContainEqual(
        expect.objectContaining({ metric: "databaseIoGb", window: "month", limitType: "disable", limit: 15, enabled: true }),
      );
      expect(await storedSyncOf(t, orgJive)).toEqual(Option.some({ status: "synced", tier: "pro", deploymentUrl: DEPLOYMENT_JIVE, syncedAt: nextHour }));
      expect(await storedSyncOf(t, orgA)).toEqual(Option.some(expect.objectContaining({ status: "synced", tier: "free", deploymentUrl: DEPLOYMENT_A })));
    });

    test("a sync that couldn't reach Convex is tried again on the next hourly run", async () => {
      const { t, orgA, orgJive } = await setUp();
      const fake = fakeConvexUsageLimitsApi();

      fake.conditions.unreachable = true;
      expect(await runHourly(t)).toEqual({ synced: 0, failed: 2, skipped: false });
      expect(await storedSyncOf(t, orgA)).toEqual(Option.some(expect.objectContaining({ status: "failed", reason: expect.stringContaining("socket closed") })));

      fake.conditions.unreachable = false;
      expect(await runHourly(t)).toEqual({ synced: 2, failed: 0, skipped: false });
      for (const organizationId of [orgA, orgJive]) {
        expect(await storedSyncOf(t, organizationId)).toEqual(Option.some(expect.objectContaining({ status: "synced" })));
      }
    });

    test("when every limit is set, a run makes one Convex list call per organization and writes nothing; a limit deleted while recorded as synced is set again", async () => {
      const startedAt = at("2027-01-02T10:05:00Z");
      const { t, orgA, orgJive } = await setUp();
      const fake = fakeConvexUsageLimitsApi();
      expect(await runHourly(t)).toEqual({ synced: 2, failed: 0, skipped: false });
      const organizations = () => t.run(async (ctx) => [await present(ctx.db.get(orgA)), await present(ctx.db.get(orgJive))]);
      const recorded = await organizations();

      fake.requests.length = 0;
      at("2027-01-02T11:05:00Z");
      expect(await runHourly(t)).toEqual({ synced: 2, failed: 0, skipped: false });
      expect(fake.requests.map(({ method, url }) => `${method} ${url}`).toSorted()).toEqual([
        `GET ${DEPLOYMENT_JIVE}/api/v1/list_usage_limits`,
        `GET ${DEPLOYMENT_A}/api/v1/list_usage_limits`,
      ]);
      expect(await organizations()).toEqual(recorded);
      expect(await storedSyncOf(t, orgJive)).toEqual(Option.some(expect.objectContaining({ status: "synced", syncedAt: startedAt })));

      // Someone deletes jive-sh's database shutoff in Convex; the stored status still says synced.
      const jiveRules = Option.getOrThrow(Option.fromUndefinedOr(fake.store.get(DEPLOYMENT_JIVE)));
      const shutoff = jiveRules.findIndex((rule) => rule.metric === "databaseIoGb" && rule.limitType === "disable");
      jiveRules.splice(shutoff, 1);
      fake.requests.length = 0;
      at("2027-01-02T12:05:00Z");
      expect(await runHourly(t)).toEqual({ synced: 2, failed: 0, skipped: false });
      expect(jiveRules).toContainEqual(expect.objectContaining({ metric: "databaseIoGb", window: "month", limitType: "disable", limit: 15, enabled: true }));
      expect(fake.requests.map(({ method, url }) => `${method} ${url}`)).toContain(`POST ${DEPLOYMENT_JIVE}/api/v1/create_usage_limit`);
    });

    test("an organization whose sync throws counts as failed and the organizations after it are still synced", async () => {
      const attempted: Array<string> = [];
      const throwingForOrgA = {
        ...modules,
        "../convex/billing.ts": async () => ({
          ...(await import("../convex/billing")),
          syncOrganizationLimits: internalActionGeneric({
            args: { organizationId: v.id("organizations") },
            handler: async (ctx, { organizationId }) => {
              const target = await present(ctx.runQuery(internal.billing.organizationLimitsTarget, { organizationId }));
              attempted.push(target.name);
              if (target.name === "org-a") throw new Error("Transient error while executing action");
              return { status: "synced" as const, tier: target.tier, created: 0, updated: 0, deleted: 0, unchanged: 8 };
            },
          }),
        }),
      };
      const { t } = await setUp(throwingForOrgA);
      fakeConvexUsageLimitsApi();

      expect(await runHourly(t)).toEqual({ synced: 1, failed: 1, skipped: false });
      expect(attempted).toEqual(["org-a", "jive-sh"]);
    });
  });
});
