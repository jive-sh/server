import { afterEach, describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { Option, Schema } from "effect";
import { api, internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import accountKeysSchema from "../convex/components/accountKeys/schema";
import { DEFAULT_ORG_DNS_CNAME_TARGET, orgDnsConfig, resolveOrgDnsTarget } from "../convex/model/orgDns";
import {
  convexSiteHostOf,
  convexSiteUrlOf,
  generateOrganizationUuid,
  isOrganizationUuid,
  ORG_DOMAIN_SUFFIX,
  orgBaseUrlOf,
  orgDomainOf,
  parseOrganizationUuid,
  UUID_PATTERN,
} from "../convex/model/organizationDomain";
import { sha256Hex } from "../convex/model/tokens";
import { refreshWorkflowCatalog } from "../convex/model/workflowCatalogReferences";
import schema from "../convex/schema";
import { answerRequests, emptyResponse, maybe, present, rememberVariables } from "./support/calls";
import { TEST_CONNECTION_KEY } from "./support/localBackend";

const restores: Array<() => void> = [];

function setEnv(values: Readonly<Record<string, string>>) {
  restores.push(rememberVariables(Object.keys(values)));
  Object.assign(process.env, values);
}

function unsetEnv(names: ReadonlyArray<string>) {
  restores.push(rememberVariables(names));
  for (const name of names) delete process.env[name];
}

afterEach(() => {
  for (const restore of restores.splice(0).reverse()) restore();
});

const sampleRepository = (seed: number, name = `repo-${seed}`) => ({
  owner: `owner-${seed}`,
  name,
  immutableId: String(700_000 + seed),
  ownerImmutableId: String(800_000 + seed),
});

function setUp() {
  const t = convexTest(schema, {
    "../convex/_generated/api.js": () => import("../convex/_generated/api.js"),
    "../convex/afterDeploy.ts": () => import("../convex/afterDeploy"),
    "../convex/billing.ts": () => import("../convex/billing"),
    "../convex/http.ts": () => import("../convex/http"),
    "../convex/organizationCreations.ts": () => import("../convex/organizationCreations"),
    "../convex/organizations.ts": () => import("../convex/organizations"),
    "../convex/packageIndex.ts": () => import("../convex/packageIndex"),
    "../convex/provisioningAudit.ts": () => import("../convex/provisioningAudit"),
    "../convex/seed.ts": () => import("../convex/seed"),
    "../convex/workflowCatalogIndex.ts": () => import("../convex/workflowCatalogIndex"),
    "../convex/workflowCatalogSync.ts": () => import("../convex/workflowCatalogSync"),
  });
  t.registerComponent("accountKeys", accountKeysSchema, {
    "../accountKeys/_generated/api.ts": () => import("../convex/components/accountKeys/_generated/api"),
    "../accountKeys/convexServer.ts": () => import("../convex/components/accountKeys/convexServer"),
  });

  const makeAccount = async (name: string) => {
    const tokenHash = await sha256Hex(name);
    return await t.run(async ({ db }) => {
      const accountId = await db.insert("accounts", {
        username: name,
        webAuthnUserId: name,
        createdAt: 1,
        platformRole: "admin",
      });
      await db.insert("sessions", {
        accountId,
        tokenHash,
        origin: "browser",
        createdAt: 1,
        expiresAt: Date.now() + 60_000,
      });
      return accountId;
    });
  };

  return { t, makeAccount };
}

interface CloudflareRecord {
  id: string;
  type: string;
  name: string;
  content: string;
  proxied: boolean;
  ttl: number;
}

const CloudflareWritePayload = Schema.Struct({
  type: Schema.String,
  name: Schema.String,
  content: Schema.String,
  proxied: Schema.Boolean,
  ttl: Schema.Number,
});

function mockCloudflareDns(initial: ReadonlyArray<CloudflareRecord> = []) {
  const records = new Map<string, CloudflareRecord>(initial.map((record) => [record.id, { ...record }]));
  const calls: Array<{
    readonly method: string;
    readonly path: string;
    readonly authorization: Option.Option<string>;
  }> = [];
  let nextId = initial.length + 1;

  const restore = answerRequests(async (request) => {
    const url = new URL(request.url);
    calls.push({
      method: request.method,
      path: url.pathname + url.search,
      authorization: Option.fromNullOr(request.headers.get("authorization")),
    });
    if (!Option.contains(Option.fromNullOr(request.headers.get("authorization")), "Bearer cf-test-token")) {
      return Response.json({ success: false, errors: [{ message: "Invalid token" }] }, { status: 403 });
    }
    if (request.method === "GET" && url.pathname === "/client/v4/zones/zone-123/dns_records") {
      const maybeNameFilter = Option.map(Option.fromNullOr(url.searchParams.get("name")), (v) => v.toLowerCase());
      const maybeTypeFilter = Option.fromNullOr(url.searchParams.get("type"));
      const matched = [...records.values()].filter(
        (record) =>
          Option.match(maybeNameFilter, {
            onNone: () => true,
            onSome: (name) => record.name.toLowerCase() === name,
          }) &&
          Option.match(maybeTypeFilter, {
            onNone: () => true,
            onSome: (type) => record.type === type,
          }),
      );
      return Response.json({ success: true, result: matched });
    }
    if (request.method === "POST" && url.pathname === "/client/v4/zones/zone-123/dns_records") {
      const payload = Schema.decodeUnknownSync(Schema.fromJsonString(CloudflareWritePayload))(await request.text());
      const id = `rec-${nextId++}`;
      const record: CloudflareRecord = { id, ...payload };
      records.set(id, record);
      return Response.json({ success: true, result: record });
    }
    const putPrefix = "/client/v4/zones/zone-123/dns_records/";
    if (request.method === "PUT" && url.pathname.startsWith(putPrefix)) {
      const id = decodeURIComponent(url.pathname.slice(putPrefix.length));
      if (!records.has(id)) return emptyResponse(404);
      const payload = Schema.decodeUnknownSync(Schema.fromJsonString(CloudflareWritePayload))(await request.text());
      const record: CloudflareRecord = { id, ...payload };
      records.set(id, record);
      return Response.json({ success: true, result: record });
    }
    return emptyResponse(404);
  });
  restores.push(restore);
  return { records, calls };
}

describe("organization domain model", () => {
  test("formats org domains, base URLs, UUIDs, and Convex site origins", () => {
    const sampleUuid = "550e8400-e29b-41d4-a716-446655440000";
    expect(ORG_DOMAIN_SUFFIX).toBe("org.jive.sh");
    expect(isOrganizationUuid(sampleUuid)).toBe(true);
    expect(isOrganizationUuid(sampleUuid.toUpperCase())).toBe(false);
    expect(isOrganizationUuid("not-a-uuid")).toBe(false);
    expect(parseOrganizationUuid(`  ${sampleUuid.toUpperCase()}  `)).toEqual(Option.some(sampleUuid));
    expect(parseOrganizationUuid("invalid")).toEqual(Option.none());
    expect(orgDomainOf(sampleUuid)).toBe("550e8400-e29b-41d4-a716-446655440000.org.jive.sh");
    expect(orgBaseUrlOf(sampleUuid)).toBe("https://550e8400-e29b-41d4-a716-446655440000.org.jive.sh");

    const generated = generateOrganizationUuid();
    expect(generated).toMatch(UUID_PATTERN);
    expect(generated).toBe(generated.toLowerCase());

    expect(convexSiteUrlOf("https://adventurous-viper-740.convex.cloud")).toEqual(Option.some("https://adventurous-viper-740.convex.site"));
    expect(convexSiteHostOf("https://adventurous-viper-740.convex.cloud")).toEqual(Option.some("adventurous-viper-740.convex.site"));
    expect(convexSiteUrlOf("https://self-hosted.example/path")).toEqual(Option.some("https://self-hosted.example"));
    expect(convexSiteHostOf("https://self-hosted.example/path")).toEqual(Option.some("self-hosted.example"));
    expect(convexSiteUrlOf("not-a-url")).toEqual(Option.none());
  });

  test("resolves Cloudflare DNS targets for proxied and unproxied modes", () => {
    unsetEnv(["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ZONE_ID", "ORG_DNS_CNAME_TARGET", "ORG_DNS_PROXIED"]);
    expect(orgDnsConfig()).toEqual(Option.none());

    setEnv({ CLOUDFLARE_API_TOKEN: "tok", CLOUDFLARE_ZONE_ID: "zone" });
    const proxiedConfig = Option.getOrThrow(orgDnsConfig());
    expect(proxiedConfig.proxied).toBe(true);
    expect(proxiedConfig.cnameTarget).toBe(DEFAULT_ORG_DNS_CNAME_TARGET);
    expect(
      resolveOrgDnsTarget({
        config: proxiedConfig,
        maybeConvexSiteHost: Option.none(),
      }),
    ).toEqual(Option.some({ target: "org-proxy.jive.sh", proxied: true }));

    setEnv({ ORG_DNS_PROXIED: "false" });
    const unproxiedConfig = Option.getOrThrow(orgDnsConfig());
    expect(unproxiedConfig.proxied).toBe(false);
    expect(
      resolveOrgDnsTarget({
        config: unproxiedConfig,
        maybeConvexSiteHost: Option.none(),
      }),
    ).toEqual(Option.none());
    expect(
      resolveOrgDnsTarget({
        config: unproxiedConfig,
        maybeConvexSiteHost: Option.some("happy-cat-1.convex.site"),
      }),
    ).toEqual(Option.some({ target: "happy-cat-1.convex.site", proxied: false }));
  });
});

describe("immutable org UUIDs and backfill", () => {
  test("assigns an immutable UUID on creation, preserves it on retries and seed updates, and exposes byUuid + list", async () => {
    unsetEnv(["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ZONE_ID"]);
    setEnv({ CONNECTION_KEY: TEST_CONNECTION_KEY });
    const { t, makeAccount } = setUp();
    const ownerId = await makeAccount("alice");

    const created = await t.action(api.organizations.create, {
      sessionToken: "alice",
      name: "acme",
      convexServer: {
        hosting: "selfHosted",
        url: "https://acme.example",
        adminKey: "secret-admin-key",
      },
      repository: sampleRepository(1, "acme"),
    });
    const uuid = Option.getOrThrow(Option.fromUndefinedOr(created.uuid));
    expect(uuid).toMatch(UUID_PATTERN);
    expect(Option.fromUndefinedOr(created.domain)).toEqual(Option.some(orgDomainOf(uuid)));

    const lookedUp = await present(t.query(api.organizations.byUuid, { uuid: uuid.toUpperCase() }));
    expect(lookedUp).toEqual({ uuid, name: "acme", domain: orgDomainOf(uuid) });
    expect(await maybe(t.query(api.organizations.byUuid, { uuid: "not-a-uuid" }))).toEqual(Option.none());
    expect(
      await maybe(
        t.query(api.organizations.byUuid, {
          uuid: "550e8400-e29b-41d4-a716-446655440000",
        }),
      ),
    ).toEqual(Option.none());

    const listed = await t.query(api.organizations.list, {
      sessionToken: "alice",
    });
    expect(listed).toEqual([
      {
        name: "acme",
        uuid,
        domain: orgDomainOf(uuid),
        codeRepositories: [{ owner: "owner-1", name: "acme" }],
        convexServer: { hosting: "selfHosted", url: "https://acme.example" },
        awaitingFirstDeploy: true,
        deployingRepository: { owner: "owner-1", name: "acme" },
      },
    ]);

    // Managed insert retry preserves the originally assigned UUID verbatim.
    const managedRepo = sampleRepository(2, "retry-org");
    await t.run(({ db }) =>
      db.insert("organizationCreations", {
        name: "retry-org",
        accountId: ownerId,
        projectRequested: true,
        deploymentRequested: true,
      }),
    );
    const firstOrgId = await t.mutation(internal.organizations.insert, {
      name: "retry-org",
      convexServer: {
        hosting: "managed",
        url: "https://retry-org.convex.cloud",
        team: 7,
      },
      createdByAccountId: ownerId,
      sessionToken: "alice",
      repository: managedRepo,
    });
    const firstRow = await present(t.run(({ db }) => db.get(firstOrgId)));
    const firstUuid = Option.getOrThrow(Option.fromUndefinedOr(firstRow.uuid));
    expect(firstUuid).toMatch(UUID_PATTERN);

    const retriedOrgId = await t.mutation(internal.organizations.insert, {
      name: "retry-org",
      convexServer: {
        hosting: "managed",
        url: "https://retry-org.convex.cloud",
        team: 7,
      },
      createdByAccountId: ownerId,
      sessionToken: "alice",
      repository: managedRepo,
    });
    expect(retriedOrgId).toBe(firstOrgId);
    const afterRetryRow = await present(t.run(({ db }) => db.get(firstOrgId)));
    expect(Option.fromUndefinedOr(afterRetryRow.uuid)).toEqual(Option.some(firstUuid));

    // Seeded organization receives a UUID and keeps it across repeated seed updates.
    const seededId = await t.mutation(internal.seed.organization, {
      organizationName: "seeded-org",
    });
    const seededUuid = Option.getOrThrow(Option.fromUndefinedOr((await present(t.run(({ db }) => db.get(seededId)))).uuid));
    expect(seededUuid).toMatch(UUID_PATTERN);

    await t.mutation(internal.seed.organization, {
      organizationName: "seeded-org",
      githubOwner: { id: "99", login: "seeded-gh" },
    });
    const seededAfterUpdate = await present(t.run(({ db }) => db.get(seededId)));
    expect(Option.fromUndefinedOr(seededAfterUpdate.uuid)).toEqual(Option.some(seededUuid));

    // Drain scheduled provisionOrgDns calls from this test before restoring environment variables.
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 10);
    });
    await t.finishInProgressScheduledFunctions();
  });

  test("backfillMissingUuids assigns UUIDs to legacy rows in bounded batches without mutating existing UUIDs", async () => {
    const { t } = setUp();
    const existingUuid = "11111111-2222-4333-8444-555555555555";
    const ids = await t.run(async ({ db }) => {
      const withUuid = await db.insert("organizations", {
        name: "already-has-uuid",
        uuid: existingUuid,
      });
      const legacyA = await db.insert("organizations", { name: "legacy-a" });
      const legacyB = await db.insert("organizations", { name: "legacy-b" });
      return { withUuid, legacyA, legacyB };
    });

    const firstPass = await t.mutation(internal.organizations.backfillMissingUuids, {});
    expect(firstPass).toEqual({ updated: 2, hasMore: false });

    const rows = await t.run(async ({ db }) => ({
      maybeWithUuid: Option.fromNullOr(await db.get(ids.withUuid)),
      maybeLegacyA: Option.fromNullOr(await db.get(ids.legacyA)),
      maybeLegacyB: Option.fromNullOr(await db.get(ids.legacyB)),
    }));
    expect(Option.flatMap(rows.maybeWithUuid, (r) => Option.fromUndefinedOr(r.uuid))).toEqual(Option.some(existingUuid));
    const uuidA = Option.getOrThrow(Option.flatMap(rows.maybeLegacyA, (r) => Option.fromUndefinedOr(r.uuid)));
    const uuidB = Option.getOrThrow(Option.flatMap(rows.maybeLegacyB, (r) => Option.fromUndefinedOr(r.uuid)));
    expect(uuidA).toMatch(UUID_PATTERN);
    expect(uuidB).toMatch(UUID_PATTERN);
    expect(uuidA).not.toBe(uuidB);

    // Idempotent second run changes nothing and preserves generated UUIDs.
    expect(await t.mutation(internal.organizations.backfillMissingUuids, {})).toEqual({ updated: 0, hasMore: false });
    const rowsAfter = await t.run(async ({ db }) => ({
      maybeLegacyA: Option.fromNullOr(await db.get(ids.legacyA)),
      maybeLegacyB: Option.fromNullOr(await db.get(ids.legacyB)),
    }));
    expect(Option.flatMap(rowsAfter.maybeLegacyA, (r) => Option.fromUndefinedOr(r.uuid))).toEqual(Option.some(uuidA));
    expect(Option.flatMap(rowsAfter.maybeLegacyB, (r) => Option.fromUndefinedOr(r.uuid))).toEqual(Option.some(uuidB));
  });

  test("afterDeploy:run idempotently backfills missing organization UUIDs and skips DNS reconcile when Cloudflare env vars are unset", async () => {
    unsetEnv(["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ZONE_ID", "ORG_DNS_CNAME_TARGET", "ORG_DNS_PROXIED"]);
    const { t } = setUp();
    const existingUuid = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    const ids = await t.run(async ({ db }) => {
      const existing = await db.insert("organizations", { name: "existing-org", uuid: existingUuid });
      const jiveSh = await db.insert("organizations", { name: "jive-sh" });
      const legacy = await db.insert("organizations", { name: "legacy-org" });
      return { existing, jiveSh, legacy };
    });

    expect(await t.action(internal.afterDeploy.run, { sourceCommitSha: "abc123", environment: "latest" })).toEqual({
      checkedProvisioningRows: 0,
      invalidProvisioningRows: 0,
      usageLimitsSynced: 0,
      usageLimitsFailed: 0,
      backfilledOrgUuids: 2,
      dnsReconcileScheduled: false,
    });

    const firstRows = await t.run(async ({ db }) => ({
      maybeExisting: Option.fromNullOr(await db.get(ids.existing)),
      maybeJiveSh: Option.fromNullOr(await db.get(ids.jiveSh)),
      maybeLegacy: Option.fromNullOr(await db.get(ids.legacy)),
    }));
    expect(Option.flatMap(firstRows.maybeExisting, (r) => Option.fromUndefinedOr(r.uuid))).toEqual(Option.some(existingUuid));
    const jiveShUuid = Option.getOrThrow(Option.flatMap(firstRows.maybeJiveSh, (r) => Option.fromUndefinedOr(r.uuid)));
    const legacyUuid = Option.getOrThrow(Option.flatMap(firstRows.maybeLegacy, (r) => Option.fromUndefinedOr(r.uuid)));
    expect(jiveShUuid).toMatch(UUID_PATTERN);
    expect(legacyUuid).toMatch(UUID_PATTERN);
    expect(jiveShUuid).not.toBe(legacyUuid);

    const scheduled = await t.run(({ db }) => db.system.query("_scheduled_functions").take(10));
    expect(scheduled.some(({ name }) => name === "organizations:reconcileAllOrgDns")).toBe(false);

    // Second deploy run is completely idempotent and preserves assigned UUIDs.
    expect(await t.action(internal.afterDeploy.run, { sourceCommitSha: "def456", environment: "latest" })).toEqual({
      checkedProvisioningRows: 0,
      invalidProvisioningRows: 0,
      usageLimitsSynced: 0,
      usageLimitsFailed: 0,
      backfilledOrgUuids: 0,
      dnsReconcileScheduled: false,
    });
    const secondRows = await t.run(async ({ db }) => ({
      maybeJiveSh: Option.fromNullOr(await db.get(ids.jiveSh)),
      maybeLegacy: Option.fromNullOr(await db.get(ids.legacy)),
    }));
    expect(Option.flatMap(secondRows.maybeJiveSh, (r) => Option.fromUndefinedOr(r.uuid))).toEqual(Option.some(jiveShUuid));
    expect(Option.flatMap(secondRows.maybeLegacy, (r) => Option.fromUndefinedOr(r.uuid))).toEqual(Option.some(legacyUuid));
  });

  test("afterDeploy:run schedules organizations:reconcileAllOrgDns after UUID backfill when Cloudflare credentials are configured", async () => {
    const cf = mockCloudflareDns();
    setEnv({
      CLOUDFLARE_API_TOKEN: "cf-test-token",
      CLOUDFLARE_ZONE_ID: "zone-123",
      CLOUDFLARE_API_BASE_URL: "https://api.cloudflare.example/client/v4",
    });
    unsetEnv(["ORG_DNS_CNAME_TARGET", "ORG_DNS_PROXIED"]);
    const { t } = setUp();
    const jiveShId = await t.run(({ db }) =>
      db.insert("organizations", {
        name: "jive-sh",
        convexServer: {
          hosting: "managed",
          url: "https://adventurous-viper-740.convex.cloud",
          team: 551884,
        },
      }),
    );

    expect(await t.action(internal.afterDeploy.run, { sourceCommitSha: "abc123", environment: "latest" })).toEqual({
      checkedProvisioningRows: 0,
      invalidProvisioningRows: 0,
      usageLimitsSynced: 0,
      usageLimitsFailed: 0,
      backfilledOrgUuids: 1,
      dnsReconcileScheduled: true,
    });

    const scheduled = await t.run(({ db }) => db.system.query("_scheduled_functions").take(10));
    expect(scheduled.some(({ name }) => name === "organizations:reconcileAllOrgDns")).toBe(true);
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 10);
    });
    await t.finishInProgressScheduledFunctions();

    const jiveShRow = await present(t.run(({ db }) => db.get(jiveShId)));
    const uuid = Option.getOrThrow(Option.fromUndefinedOr(jiveShRow.uuid));
    expect(uuid).toMatch(UUID_PATTERN);
    expect([...cf.records.values()]).toEqual([
      {
        id: "rec-1",
        type: "CNAME",
        name: orgDomainOf(uuid),
        content: "org-proxy.jive.sh",
        proxied: true,
        ttl: 1,
      },
    ]);
  });
});

describe("automatic Cloudflare DNS provisioning", () => {
  test("skips cleanly when Cloudflare credentials are unconfigured", async () => {
    unsetEnv(["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ZONE_ID", "ORG_DNS_CNAME_TARGET", "ORG_DNS_PROXIED"]);
    const { t } = setUp();
    const orgId = await t.run(({ db }) =>
      db.insert("organizations", {
        name: "unconfigured-org",
        uuid: "22222222-3333-4444-8555-666666666666",
        convexServer: {
          hosting: "managed",
          url: "https://cool-duck-1.convex.cloud",
          team: 7,
        },
      }),
    );

    expect(
      await t.action(internal.organizations.provisionOrgDns, {
        organizationId: orgId,
      }),
    ).toEqual({
      status: "skipped",
      reason: "Cloudflare DNS credentials are not configured on this server.",
    });
    expect(await t.action(internal.organizations.reconcileAllOrgDns, {})).toEqual({
      configured: false,
      created: 0,
      updated: 0,
      unchanged: 0,
      skipped: 0,
      failed: 0,
    });
  });

  test("schedules provisionOrgDns on org creation and idempotently creates, preserves, and updates CNAME records", async () => {
    const cf = mockCloudflareDns();
    setEnv({
      CLOUDFLARE_API_TOKEN: "cf-test-token",
      CLOUDFLARE_ZONE_ID: "zone-123",
      CLOUDFLARE_API_BASE_URL: "https://api.cloudflare.example/client/v4",
    });
    unsetEnv(["ORG_DNS_CNAME_TARGET", "ORG_DNS_PROXIED"]);

    const { t, makeAccount } = setUp();
    const ownerId = await makeAccount("alice");
    const orgId = await t.mutation(internal.organizations.insert, {
      name: "dns-org",
      convexServer: {
        hosting: "managed",
        url: "https://bright-otter-9.convex.cloud",
        team: 7,
      },
      createdByAccountId: ownerId,
      repository: sampleRepository(10, "dns-org"),
    });
    const scheduled = await t.run(({ db }) => db.system.query("_scheduled_functions").take(10));
    expect(scheduled.some(({ name }) => name === "organizations:provisionOrgDns")).toBe(true);
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 10);
    });
    await t.finishInProgressScheduledFunctions();

    const row = await present(t.run(({ db }) => db.get(orgId)));
    const uuid = Option.getOrThrow(Option.fromUndefinedOr(row.uuid));
    const domain = orgDomainOf(uuid);

    // Scheduled provisionOrgDns created the proxied CNAME pointing to org-proxy.jive.sh.
    expect([...cf.records.values()]).toEqual([
      {
        id: "rec-1",
        type: "CNAME",
        name: domain,
        content: "org-proxy.jive.sh",
        proxied: true,
        ttl: 1,
      },
    ]);

    // Running provisionOrgDns again is an idempotent no-op.
    expect(
      await t.action(internal.organizations.provisionOrgDns, {
        organizationId: orgId,
      }),
    ).toEqual({
      status: "unchanged",
      recordId: "rec-1",
      domain,
      target: "org-proxy.jive.sh",
      proxied: true,
    });

    // Switching to ORG_DNS_PROXIED=false updates the CNAME in-place to the Convex site host with proxied: false.
    setEnv({ ORG_DNS_PROXIED: "false" });
    expect(
      await t.action(internal.organizations.provisionOrgDns, {
        organizationId: orgId,
      }),
    ).toEqual({
      status: "updated",
      recordId: "rec-1",
      domain,
      target: "bright-otter-9.convex.site",
      proxied: false,
    });
    expect([...cf.records.values()]).toEqual([
      {
        id: "rec-1",
        type: "CNAME",
        name: domain,
        content: "bright-otter-9.convex.site",
        proxied: false,
        ttl: 1,
      },
    ]);

    // reconcileAllOrgDns reconciles existing orgs (including ones missing UUIDs, counted as skipped).
    unsetEnv(["ORG_DNS_PROXIED"]);
    setEnv({ ORG_DNS_CNAME_TARGET: "custom-proxy.jive.sh" });
    await t.run(async ({ db }) => {
      await db.insert("organizations", { name: "legacy-without-uuid" });
      await db.insert("organizations", {
        name: "jive-sh",
        uuid: "33333333-4444-4555-8666-777777777777",
      });
    });
    expect(await t.action(internal.organizations.reconcileAllOrgDns, {})).toEqual({
      configured: true,
      created: 1,
      updated: 1,
      unchanged: 0,
      skipped: 1,
      failed: 0,
    });
  });

  test("returns failed outcome without throwing when Cloudflare rejects the API request", async () => {
    mockCloudflareDns();
    setEnv({
      CLOUDFLARE_API_TOKEN: "wrong-token",
      CLOUDFLARE_ZONE_ID: "zone-123",
      CLOUDFLARE_API_BASE_URL: "https://api.cloudflare.example/client/v4",
    });
    const { t } = setUp();
    const orgId: Id<"organizations"> = await t.run(({ db }) =>
      db.insert("organizations", {
        name: "failing-dns-org",
        uuid: "44444444-5555-4666-8777-888888888888",
      }),
    );

    expect(
      await t.action(internal.organizations.provisionOrgDns, {
        organizationId: orgId,
      }),
    ).toEqual({
      status: "failed",
      reason: "Cloudflare DNS lookup returned HTTP 403.",
    });
  });
});

describe("authenticated /internal/org-origin endpoint", () => {
  test("rejects missing or wrong token, validates UUID, returns 404 for unknown UUID, and returns convexSiteUrl for valid UUID", async () => {
    unsetEnv(["EDGE_INTERNAL_TOKEN"]);
    const { t } = setUp();
    const managedUuid = "550e8400-e29b-41d4-a716-446655440000";
    const selfHostedUuid = "660e8400-e29b-41d4-a716-446655440000";
    const serverLessUuid = "770e8400-e29b-41d4-a716-446655440000";
    await t.run(async ({ db }) => {
      await db.insert("organizations", {
        name: "jive-sh",
        uuid: managedUuid,
        convexServer: {
          hosting: "managed",
          url: "https://adventurous-viper-740.convex.cloud",
          team: 551884,
        },
      });
      await db.insert("organizations", {
        name: "self-hosted-org",
        uuid: selfHostedUuid,
        convexServer: {
          hosting: "selfHosted",
          url: "https://org.acme.example",
        },
      });
      await db.insert("organizations", {
        name: "no-server-org",
        uuid: serverLessUuid,
      });
    });

    // Fail-closed when EDGE_INTERNAL_TOKEN is not configured on the server.
    expect(
      (
        await t.fetch(`/internal/org-origin?uuid=${managedUuid}`, {
          headers: { authorization: "Bearer any" },
        })
      ).status,
    ).toBe(401);

    setEnv({ EDGE_INTERNAL_TOKEN: "edge-shared-secret" });
    // Missing or wrong bearer token rejected with 401.
    expect((await t.fetch(`/internal/org-origin?uuid=${managedUuid}`)).status).toBe(401);
    expect(
      (
        await t.fetch(`/internal/org-origin?uuid=${managedUuid}`, {
          headers: { authorization: "Bearer wrong-secret" },
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await t.fetch(`/internal/org-origin?uuid=${managedUuid}`, {
          headers: { authorization: "Basic edge-shared-secret" },
        })
      ).status,
    ).toBe(401);

    const authHeaders = { authorization: "Bearer edge-shared-secret" };

    // Missing or malformed UUID rejected with 400.
    expect((await t.fetch("/internal/org-origin", { headers: authHeaders })).status).toBe(400);
    expect(
      (
        await t.fetch("/internal/org-origin?uuid=not-a-uuid", {
          headers: authHeaders,
        })
      ).status,
    ).toBe(400);

    // Unknown UUID or org without Convex server returns 404.
    expect((await t.fetch("/internal/org-origin?uuid=880e8400-e29b-41d4-a716-446655440000", { headers: authHeaders })).status).toBe(404);
    expect(
      (
        await t.fetch(`/internal/org-origin?uuid=${serverLessUuid}`, {
          headers: authHeaders,
        })
      ).status,
    ).toBe(404);

    // Valid managed org UUID resolves .convex.cloud -> .convex.site.
    const managedResponse = await t.fetch(`/internal/org-origin?uuid=${managedUuid.toUpperCase()}`, { headers: authHeaders });
    expect(managedResponse.status).toBe(200);
    expect(Option.fromNullOr(managedResponse.headers.get("cache-control"))).toEqual(Option.some("no-store"));
    expect(await managedResponse.json()).toEqual({
      uuid: managedUuid,
      name: "jive-sh",
      convexSiteUrl: "https://adventurous-viper-740.convex.site",
    });

    // Valid self-hosted org UUID resolves its normalized origin.
    const selfHostedResponse = await t.fetch(`/internal/org-origin?uuid=${selfHostedUuid}`, { headers: authHeaders });
    expect(selfHostedResponse.status).toBe(200);
    expect(await selfHostedResponse.json()).toEqual({
      uuid: selfHostedUuid,
      name: "self-hosted-org",
      convexSiteUrl: "https://org.acme.example",
    });
  });
});

describe("DISABLE_CONVEX_PACKAGE_INDEXER guard", () => {
  test("short-circuits packageIndex.refresh and workflowCatalogSync without hitting npm while keeping packageIndex:list intact", async () => {
    const { t } = setUp();
    await t.run(async ({ db }) => {
      await db.insert("publicPackageNames", {
        name: "jive-abstract-sample",
        kind: "abstraction",
        firstSeenAt: 1_700_000_000_000,
      });
      await db.insert("publicPackageNames", {
        name: "jive-agentic-workflow-sample",
        kind: "workflow",
        firstSeenAt: 1_700_000_000_001,
      });
    });

    let fetchCount = 0;
    restores.push(
      answerRequests(() => {
        fetchCount += 1;
        throw new Error("fetch must not be called when DISABLE_CONVEX_PACKAGE_INDEXER=true");
      }),
    );

    setEnv({ DISABLE_CONVEX_PACKAGE_INDEXER: "true" });
    expect(await t.action(internal.packageIndex.refresh, {})).toBe(0);
    await t.action(refreshWorkflowCatalog, {});
    await t.action(internal.workflowCatalogSync.refreshCompletions, {});
    expect(fetchCount).toBe(0);

    // Public read queries continue serving indexed packages unchanged.
    const listed = await t.query(api.packageIndex.list, {});
    expect(listed).toEqual([
      {
        name: "jive-abstract-sample",
        kind: "abstraction",
        firstSeenAt: 1_700_000_000_000,
        npmUrl: "https://www.npmjs.com/package/jive-abstract-sample",
      },
      {
        name: "jive-agentic-workflow-sample",
        kind: "workflow",
        firstSeenAt: 1_700_000_000_001,
        npmUrl: "https://www.npmjs.com/package/jive-agentic-workflow-sample",
      },
    ]);
  });
});
