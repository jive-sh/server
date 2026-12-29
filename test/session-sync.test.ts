import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { defineSchema, getFunctionName, queryGeneric } from "convex/server";
import { v } from "convex/values";
import { convexTest } from "convex-test";
import { Effect, Option, Schema } from "effect";
import { api, internal } from "../convex/_generated/api";
import accountKeysSchema from "../convex/components/accountKeys/schema";
import { SHARED_PIPELINE_WORKFLOW_REF } from "../convex/model/connectorPermissions";
import {
  deriveOrgMaster,
  deriveOrgSessionToken,
  deriveOrgSessionTokenFromMaster,
  ORG_SESSION_TOKEN_PREFIX,
  orgSessionTokenHashFromMaster,
  SESSION_SYNC_SECRET_PREFIX,
  SESSION_SYNC_SIGNATURE_HEADER,
  SESSION_SYNC_TIMESTAMP_HEADER,
  signSessionSyncPush,
  verifySessionSyncPush,
} from "../convex/model/orgSessionToken";
import { sealWithDeploymentKey } from "../convex/model/sealing";
import { liveSession, SESSION_MS } from "../convex/model/sessions";
import { COARSE_RENEWAL_SYNC_MS } from "../convex/model/sessionSync";
import { sha256Hex } from "../convex/model/tokens";
import schema from "../convex/schema";
import { answerRequests, fieldsOf, firstOf, lastOf, nthOf, present, printedFields, rememberVariables } from "./support/calls";

const SEALING_KEY = `1:${btoa(String.fromCharCode(...new Uint8Array(32).fill(5)))}`;
const restores: Array<() => void> = [];

beforeEach(() => {
  restores.push(rememberVariables(["CONNECTION_KEY"]));
  process.env["CONNECTION_KEY"] = SEALING_KEY;
});

afterEach(() => {
  for (const restore of restores.splice(0).reverse()) restore();
});

const modules = {
  "../convex/_generated/api.js": () => import("../convex/_generated/api.js"),
  "../convex/auth.ts": () => import("../convex/auth"),
  "../convex/sessions.ts": () => import("../convex/sessions"),
  "../convex/linkedDevices.ts": () => import("../convex/linkedDevices"),
  "../convex/organizationHandoff.ts": () => import("../convex/organizationHandoff"),
  "../convex/organizationMemberships.ts": () => import("../convex/organizationMemberships"),
  "../convex/organizations.ts": () => import("../convex/organizations"),
  "../convex/pipelineSessions.ts": () => import("../convex/pipelineSessions"),
  "../convex/sessionSync.ts": () => import("../convex/sessionSync"),
};

const emptyConnectorSchema = defineSchema({});
const CONNECTOR_MOUNTS = ["backendHostConvex", "computeDigitalOcean", "domainHostCloudflare", "gitHostGithub", "packageRegistryNpm", "taskBoardJira"] as const;

function registerAccountKeys(t: ReturnType<typeof convexTest>) {
  t.registerComponent("accountKeys", accountKeysSchema, {
    "../convex/components/accountKeys/_generated/api.ts": () => import("../convex/components/accountKeys/_generated/api"),
    "../convex/components/accountKeys/accessTokenSigningKey.ts": () => import("../convex/components/accountKeys/accessTokenSigningKey"),
    "../convex/components/accountKeys/convexServer.ts": () => import("../convex/components/accountKeys/convexServer"),
    "../convex/components/accountKeys/npmConnection.ts": () => import("../convex/components/accountKeys/npmConnection"),
  });
  for (const mount of CONNECTOR_MOUNTS) {
    t.registerComponent(mount, emptyConnectorSchema, {
      "./_generated/api.js": () => Promise.resolve({}),
      "./connection.ts": async () => ({
        types: queryGeneric({ args: {}, handler: () => [] }),
        forOrganization: queryGeneric({ args: { organization: v.string() }, handler: () => [] }),
      }),
    });
  }
}

interface RecordedPush {
  readonly url: string;
  readonly timestamp: number;
  readonly signature: string;
  readonly rawBody: string;
  readonly parsed: Readonly<Record<string, unknown>>;
}

const EventKindSchema = Schema.Struct({
  event: Schema.Struct({
    kind: Schema.String,
  }),
});

const UpsertEventSchema = Schema.Struct({
  event: Schema.Struct({
    kind: Schema.Literal("upsert"),
    session: Schema.Record(Schema.String, Schema.Unknown),
  }),
});

const eventKindOf = (push: RecordedPush): string => Schema.decodeUnknownSync(EventKindSchema)(push.parsed).event.kind;

function deployIdentityFor(
  input: {
    readonly repositoryId: string;
    readonly repositoryOwnerId: string;
    readonly owner: string;
    readonly name: string;
  },
  ref = "refs/heads/main",
) {
  const slug = `${input.owner}/${input.name}`;
  return {
    issuer: "https://token.actions.githubusercontent.com",
    subject: `repo:${slug}:ref:${ref}`,
    repository_id: input.repositoryId,
    repository_owner_id: input.repositoryOwnerId,
    repository: slug,
    workflow_ref: `${slug}/.github/workflows/pipeline.yml@${ref}`,
    job_workflow_ref: SHARED_PIPELINE_WORKFLOW_REF,
    ref,
    ref_protected: "false",
    event_name: "push",
    runner_environment: "github-hosted",
    environment: "Production",
  };
}

describe("per-organization derived session credentials", () => {
  test("two-stage HMAC derivation is deterministic, domain-separated per org, and cannot replay against @jive-sh/server or another org", async () => {
    const sessionToken = "jive_test_raw_session_token_value";
    const orgMaster = await deriveOrgMaster(sessionToken);
    const orgA = await deriveOrgSessionToken(sessionToken, "org-alpha");
    const orgAFromMaster = await deriveOrgSessionTokenFromMaster(orgMaster, "org-alpha");
    const orgB = await deriveOrgSessionToken(sessionToken, "org-beta");

    expect(orgA.startsWith(ORG_SESSION_TOKEN_PREFIX)).toBe(true);
    expect(orgA).toBe(orgAFromMaster);
    expect(orgA).not.toBe(orgB);
    expect(orgA).not.toBe(sessionToken);
    expect(orgA).not.toBe(orgMaster);
    expect(await sha256Hex(orgA)).toBe(await orgSessionTokenHashFromMaster(orgMaster, "org-alpha"));
    expect(await sha256Hex(orgA)).not.toBe(await sha256Hex(orgB));
    expect(await sha256Hex(orgA)).not.toBe(await sha256Hex(sessionToken));

    // Prove Org A's derived token is rejected by @jive-sh/server's `liveSession`.
    const t = convexTest(schema, modules);
    await t.run(async ({ db }) => {
      const accountId = await db.insert("accounts", { username: "alice", webAuthnUserId: "alice", createdAt: 1 });
      await db.insert("sessions", {
        accountId,
        tokenHash: await sha256Hex(sessionToken),
        origin: "browser",
        createdAt: 1,
        expiresAt: Date.now() + SESSION_MS,
      });
    });
    const centralCheck = await t.run(async ({ db }) => ({
      withRaw: Option.isSome(await liveSession(db, sessionToken)),
      withOrgA: Option.isSome(await liveSession(db, orgA)),
      withOrgMaster: Option.isSome(await liveSession(db, orgMaster)),
    }));
    expect(centralCheck).toEqual({ withRaw: true, withOrgA: false, withOrgMaster: false });
  });

  test("signed push verification enforces secret, body integrity, and 5-minute replay window", async () => {
    const secret = "jive_sync_test_secret_1234567890";
    const now = 1_700_000_000_000;
    const rawBody = JSON.stringify({ organization: "org-alpha", seq: 1, sentAt: now, event: { kind: "heartbeat" } });
    const signature = await signSessionSyncPush({ secret, timestamp: now, rawBody });

    expect(await verifySessionSyncPush({ secret, timestamp: now, rawBody, signature, now })).toBe(true);
    expect(await verifySessionSyncPush({ secret: "wrong-secret", timestamp: now, rawBody, signature, now })).toBe(false);
    expect(await verifySessionSyncPush({ secret, timestamp: now, rawBody: rawBody + " ", signature, now })).toBe(false);
    expect(await verifySessionSyncPush({ secret, timestamp: now - 6 * 60_000, rawBody, signature, now })).toBe(false);
    expect(await verifySessionSyncPush({ secret, timestamp: now + 6 * 60_000, rawBody, signature, now })).toBe(false);
  });
});

describe("session push-sync outbox and membership-driven fan-out", () => {
  test("pushes upsert (strictly without role or raw sessionToken), revoke on sign-out, member add/remove, heartbeat, retries on failure, and preserves Phase 1 dual-accept", async () => {
    const t = convexTest(schema, modules);
    const pushes: Array<RecordedPush> = [];
    let failPushes = false;

    restores.push(
      answerRequests(async (request) => {
        const rawBody = await request.text();
        if (failPushes) {
          return new Response("upstream down", { status: 503 });
        }
        pushes.push({
          url: request.url,
          timestamp: Number(Option.getOrElse(Option.fromNullOr(request.headers.get(SESSION_SYNC_TIMESTAMP_HEADER)), () => "0")),
          signature: Option.getOrElse(Option.fromNullOr(request.headers.get(SESSION_SYNC_SIGNATURE_HEADER)), () => ""),
          rawBody,
          parsed: printedFields(rawBody),
        });
        return Response.json({ ok: true });
      }),
    );

    const ownerToken = "jive_owner_session_token";
    const memberToken = "jive_member_session_token";
    const now = Date.now();
    const ownerSealedMaster = await Effect.runPromise(sealWithDeploymentKey(await deriveOrgMaster(ownerToken)));
    const memberSealedMaster = await Effect.runPromise(sealWithDeploymentKey(await deriveOrgMaster(memberToken)));

    const setup = await t.run(async ({ db }) => {
      const ownerId = await db.insert("accounts", { username: "owner", webAuthnUserId: "owner", createdAt: now });
      const memberId = await db.insert("accounts", { username: "member", webAuthnUserId: "member", createdAt: now });
      const passkeyId = await db.insert("passkeys", { accountId: ownerId, credentialId: "cred-owner", publicKey: "pk", createdAt: now });
      const ownerDeviceId = await db.insert("linkedDevices", { accountId: ownerId, kind: "browser", trusted: false, firstSeenAt: now });
      const memberDeviceId = await db.insert("linkedDevices", { accountId: memberId, kind: "computer", trusted: true, firstSeenAt: now });
      const ownerSessionId = await db.insert("sessions", {
        accountId: ownerId,
        tokenHash: await sha256Hex(ownerToken),
        origin: "browser",
        deviceId: ownerDeviceId,
        passkeyId,
        createdAt: now,
        expiresAt: now + SESSION_MS,
        sealedOrgMaster: ownerSealedMaster.sealed,
        orgMasterKeyVersion: ownerSealedMaster.keyVersion,
        lastSyncedExpiresAt: now + SESSION_MS,
      });
      const memberSessionId = await db.insert("sessions", {
        accountId: memberId,
        tokenHash: await sha256Hex(memberToken),
        origin: "signInRequest",
        deviceId: memberDeviceId,
        createdAt: now,
        expiresAt: now + SESSION_MS,
        sealedOrgMaster: memberSealedMaster.sealed,
        orgMasterKeyVersion: memberSealedMaster.keyVersion,
        lastSyncedExpiresAt: now + SESSION_MS,
      });
      const orgId = await db.insert("organizations", {
        name: "acme-org",
        membershipsInitialized: true,
        convexServer: { hosting: "managed", team: 1, url: "https://acme-org.convex.cloud" },
      });
      await db.insert("organizationMemberships", { organizationId: orgId, accountId: ownerId, role: "owner" });
      return { ownerId, memberId, passkeyId, ownerDeviceId, memberDeviceId, ownerSessionId, memberSessionId, orgId };
    });

    // 1. Configure org sync -> enqueues snapshot with owner's live session (auto-drained by scheduled action).
    const { syncSecret } = await t.action(internal.sessionSync.configureOrganization, { organizationId: setup.orgId });
    await t.finishAllScheduledFunctions(() => {});

    expect(pushes).toHaveLength(1);
    const firstPush = firstOf(pushes);
    expect(firstPush.url).toBe("https://acme-org.convex.site/jive/session-sync");
    expect(
      await verifySessionSyncPush({
        secret: syncSecret,
        timestamp: firstPush.timestamp,
        rawBody: firstPush.rawBody,
        signature: firstPush.signature,
        now: firstPush.timestamp,
      }),
    ).toBe(true);
    expect(firstPush.rawBody).not.toContain(ownerToken);
    expect(firstPush.rawBody).not.toContain('"role"');
    expect(firstPush.parsed).toEqual({
      organization: "acme-org",
      seq: 1,
      sentAt: firstPush.timestamp,
      event: {
        kind: "snapshot",
        sessions: [
          {
            sessionId: setup.ownerSessionId,
            accountId: setup.ownerId,
            orgTokenHash: await sha256Hex(await deriveOrgSessionToken(ownerToken, "acme-org")),
            deviceId: setup.ownerDeviceId,
            expiresAt: expect.any(Number),
          },
        ],
      },
    });

    // 2. Adding member via `organizationMemberships:add` pushes member's live session (no `role`!).
    await t.mutation(api.organizationMemberships.add, { sessionToken: ownerToken, name: "acme-org", username: "member", role: "member" });
    await t.finishAllScheduledFunctions(() => {});
    expect(pushes).toHaveLength(2);
    const addPush = nthOf(pushes, 1);
    expect(addPush.rawBody).not.toContain('"role"');
    expect(addPush.rawBody).not.toContain(memberToken);
    expect(addPush.parsed).toMatchObject({
      organization: "acme-org",
      seq: 2,
      event: {
        kind: "upsert",
        session: {
          sessionId: setup.memberSessionId,
          accountId: setup.memberId,
          orgTokenHash: await sha256Hex(await deriveOrgSessionToken(memberToken, "acme-org")),
          deviceId: setup.memberDeviceId,
        },
      },
    });
    const decodedAddEvent = Schema.decodeUnknownSync(UpsertEventSchema)(addPush.parsed);
    expect(Object.keys(decodedAddEvent.event.session).sort()).toEqual(["accountId", "deviceId", "expiresAt", "orgTokenHash", "sessionId"]);

    // 3. New sign-in via `auth:openSession` enqueues upsert for every org in `organizationMemberships`.
    const secondOwnerToken = "jive_owner_second_session";
    const secondMaster = await Effect.runPromise(sealWithDeploymentKey(await deriveOrgMaster(secondOwnerToken)));
    await t.mutation(internal.auth.openSession, {
      accountId: setup.ownerId,
      passkeyId: setup.passkeyId,
      tokenHash: await sha256Hex(secondOwnerToken),
      sealedOrgMaster: secondMaster.sealed,
      orgMasterKeyVersion: secondMaster.keyVersion,
    });
    await t.finishAllScheduledFunctions(() => {});
    expect(pushes).toHaveLength(3);
    expect(nthOf(pushes, 2).parsed).toMatchObject({
      seq: 3,
      event: {
        kind: "upsert",
        session: {
          accountId: setup.ownerId,
          orgTokenHash: await sha256Hex(await deriveOrgSessionToken(secondOwnerToken, "acme-org")),
        },
      },
    });

    // 4. Sign-out revokes immediately; failed delivery stays in outbox and succeeds on retry.
    failPushes = true;
    await t.mutation(api.sessions.signOut, { sessionToken: secondOwnerToken });
    await t.finishInProgressScheduledFunctions();
    const afterFailure = await t.run(async ({ db }) =>
      db
        .query("orgSessionSyncOutbox")
        .withIndex("by_organization_and_seq", (q) => q.eq("organizationId", setup.orgId))
        .take(10),
    );
    if (afterFailure.length > 0 && firstOf(afterFailure).attempts === 0) {
      const failedDrain = await t.action(internal.sessionSync.drainOrganization, { organizationId: setup.orgId });
      expect(failedDrain).toEqual({ delivered: 0, failed: true });
    }
    expect(pushes).toHaveLength(3);

    // Restore upstream, move nextAttemptAt to now, and retry drain.
    failPushes = false;
    await t.run(async ({ db }) => {
      const pending = await db
        .query("orgSessionSyncOutbox")
        .withIndex("by_organization_and_seq", (q) => q.eq("organizationId", setup.orgId))
        .take(10);
      expect(pending.length).toBeGreaterThanOrEqual(1);
      for (const row of pending) await db.patch(row._id, { nextAttemptAt: 0 });
    });
    const retryDrain = await t.action(internal.sessionSync.drainOrganization, { organizationId: setup.orgId });
    expect(retryDrain.failed).toBe(false);
    expect(pushes.some((push) => eventKindOf(push) === "revoke")).toBe(true);

    // 5. Removing member from org pushes `revokeAccount`.
    await t.mutation(api.organizationMemberships.remove, { sessionToken: ownerToken, name: "acme-org", username: "member" });
    await t.finishAllScheduledFunctions(() => {});
    const removePush = lastOf(pushes);
    expect(removePush.parsed).toMatchObject({
      organization: "acme-org",
      event: {
        kind: "revokeAccount",
        accountId: setup.memberId,
      },
    });

    // 6. Coarse 6h renewal sync: renewing within 6h does not enqueue, renewing after >=6h does.
    const countBeforeRenew = pushes.length;
    await t.mutation(api.sessions.renew, { sessionToken: ownerToken });
    await t.finishAllScheduledFunctions(() => {});
    expect(pushes.length).toBe(countBeforeRenew);

    await t.run(({ db }) => db.patch(setup.ownerSessionId, { lastSyncedExpiresAt: Date.now() + SESSION_MS - COARSE_RENEWAL_SYNC_MS - 1_000 }));
    await t.mutation(api.sessions.renew, { sessionToken: ownerToken });
    await t.finishAllScheduledFunctions(() => {});
    expect(pushes.length).toBe(countBeforeRenew + 1);
    expect(eventKindOf(lastOf(pushes))).toBe("upsert");

    // 7. Heartbeat cron enqueues heartbeat when lastConfirmedSyncAt is stale (using index range) and respects retry backoff.
    await t.run(async ({ db }) => {
      const maybeState = Option.fromNullOr(
        await db
          .query("orgSessionSyncState")
          .withIndex("by_organization", (q) => q.eq("organizationId", setup.orgId))
          .unique(),
      );
      if (Option.isSome(maybeState)) await db.patch(maybeState.value._id, { lastConfirmedSyncAt: Date.now() - 3 * 60_000 });
    });
    expect(await t.mutation(internal.sessionSync.enqueueHeartbeats, {})).toBe(1);
    await t.finishAllScheduledFunctions(() => {});
    expect(eventKindOf(lastOf(pushes))).toBe("heartbeat");

    // Fresh org is skipped by the index range query.
    expect(await t.mutation(internal.sessionSync.enqueueHeartbeats, {})).toBe(0);

    // 8. Head-of-line ordering & backoff respect: if seq=N is backing off (`nextAttemptAt > now`) and seq=N+1 is ready,
    //    `readPendingOutbox` returns [] (never delivers seq=N+1 out of order) and `enqueueHeartbeats` does not bypass backoff.
    const pushesBeforeHol = pushes.length;
    await t.run(async ({ db }) => {
      const state = await present(
        db
          .query("orgSessionSyncState")
          .withIndex("by_organization", (q) => q.eq("organizationId", setup.orgId))
          .unique(),
      );
      const baseSeq = state.nextSeq;
      const future = Date.now() + 60_000;
      await db.patch(state._id, { nextSeq: baseSeq + 2, lastConfirmedSyncAt: Date.now() - 3 * 60_000 });
      await db.insert("orgSessionSyncOutbox", {
        organizationId: setup.orgId,
        seq: baseSeq,
        event: { kind: "heartbeat" },
        attempts: 1,
        nextAttemptAt: future,
        createdAt: Date.now(),
      });
      await db.insert("orgSessionSyncOutbox", {
        organizationId: setup.orgId,
        seq: baseSeq + 1,
        event: { kind: "heartbeat" },
        attempts: 0,
        nextAttemptAt: 0,
        createdAt: Date.now(),
      });
    });
    const holBatch = await present(t.query(internal.sessionSync.readPendingOutbox, { organizationId: setup.orgId, now: Date.now() }));
    expect(holBatch.entries).toEqual([]);
    expect(await t.mutation(internal.sessionSync.enqueueHeartbeats, {})).toBe(0);
    await t.finishInProgressScheduledFunctions();
    expect(pushes.length).toBe(pushesBeforeHol);

    // 9. Phase 1 dual-accept: organizations:accessToken remains available in 0.75.0 so existing clients keep working.
    expect(getFunctionName(api.organizations.accessToken)).toBe("organizations:accessToken");
  });

  test("lazy sealedOrgMaster backfill syncs pre-existing sessions on sessions:renew and organizations:accessToken without re-login", async () => {
    const t = convexTest(schema, modules);
    registerAccountKeys(t);
    const pushes: Array<RecordedPush> = [];

    restores.push(
      answerRequests(async (request) => {
        const rawBody = await request.text();
        pushes.push({
          url: request.url,
          timestamp: Number(Option.getOrElse(Option.fromNullOr(request.headers.get(SESSION_SYNC_TIMESTAMP_HEADER)), () => "0")),
          signature: Option.getOrElse(Option.fromNullOr(request.headers.get(SESSION_SYNC_SIGNATURE_HEADER)), () => ""),
          rawBody,
          parsed: printedFields(rawBody),
        });
        return Response.json({ ok: true });
      }),
    );

    const legacyRenewToken = "jive_pre075_legacy_renew_session";
    const legacyAccessTokenSession = "jive_pre075_legacy_access_token_session";
    const now = Date.now();

    const setup = await t.run(async ({ db }) => {
      const accountId = await db.insert("accounts", { username: "legacy", webAuthnUserId: "legacy", createdAt: now });
      const deviceId = await db.insert("linkedDevices", { accountId, kind: "browser", trusted: false, firstSeenAt: now });
      // Pre-0.75.0 sessions: tokenHash only, NO sealedOrgMaster / orgMasterKeyVersion.
      const renewSessionId = await db.insert("sessions", {
        accountId,
        tokenHash: await sha256Hex(legacyRenewToken),
        origin: "browser",
        deviceId,
        createdAt: now - 10_000,
        expiresAt: now + SESSION_MS - 10_000,
      });
      const accessSessionId = await db.insert("sessions", {
        accountId,
        tokenHash: await sha256Hex(legacyAccessTokenSession),
        origin: "signInRequest",
        deviceId,
        createdAt: now - 10_000,
        expiresAt: now + SESSION_MS - 10_000,
      });
      const orgA = await db.insert("organizations", {
        name: "legacy-org-a",
        membershipsInitialized: true,
        convexServer: { hosting: "managed", team: 1, url: "https://legacy-org-a.convex.cloud" },
      });
      const orgB = await db.insert("organizations", {
        name: "legacy-org-b",
        membershipsInitialized: true,
        convexServer: { hosting: "managed", team: 1, url: "https://legacy-org-b.convex.cloud" },
      });
      await db.insert("organizationMemberships", { organizationId: orgA, accountId, role: "owner" });
      await db.insert("organizationMemberships", { organizationId: orgB, accountId, role: "member" });
      return { accountId, deviceId, renewSessionId, accessSessionId, orgA, orgB };
    });

    // Configure sync on both orgs. Initial snapshot has 0 sessions because neither legacy session has sealedOrgMaster yet.
    await t.action(internal.sessionSync.configureOrganization, { organizationId: setup.orgA });
    await t.action(internal.sessionSync.configureOrganization, { organizationId: setup.orgB });
    await t.finishAllScheduledFunctions(() => {});
    expect(pushes).toHaveLength(2);
    expect(fieldsOf(firstOf(pushes).parsed["event"])).toEqual({ kind: "snapshot", sessions: [] });
    expect(fieldsOf(nthOf(pushes, 1).parsed["event"])).toEqual({ kind: "snapshot", sessions: [] });

    // A. Legacy session calls `sessions:renew` -> lazily seals orgMaster, patches row, and pushes UPSERT to BOTH orgs!
    const renewed = await present(t.mutation(api.sessions.renew, { sessionToken: legacyRenewToken }));
    expect(renewed.username).toBe("legacy");
    await t.finishAllScheduledFunctions(() => {});

    const backfilledRenewRow = await present(t.run(({ db }) => db.get(setup.renewSessionId)));
    expect(Option.isSome(Option.fromUndefinedOr(backfilledRenewRow.sealedOrgMaster))).toBe(true);
    expect(Option.fromUndefinedOr(backfilledRenewRow.orgMasterKeyVersion)).toEqual(Option.some(1));

    const renewUpserts = pushes.slice(2);
    expect(renewUpserts).toHaveLength(2);
    const expectedHashA = await sha256Hex(await deriveOrgSessionToken(legacyRenewToken, "legacy-org-a"));
    const expectedHashB = await sha256Hex(await deriveOrgSessionToken(legacyRenewToken, "legacy-org-b"));
    expect(renewUpserts.map((push) => push.parsed)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          organization: "legacy-org-a",
          event: {
            kind: "upsert",
            session: expect.objectContaining({
              sessionId: setup.renewSessionId,
              accountId: setup.accountId,
              orgTokenHash: expectedHashA,
              deviceId: setup.deviceId,
            }),
          },
        }),
        expect.objectContaining({
          organization: "legacy-org-b",
          event: {
            kind: "upsert",
            session: expect.objectContaining({
              sessionId: setup.renewSessionId,
              accountId: setup.accountId,
              orgTokenHash: expectedHashB,
              deviceId: setup.deviceId,
            }),
          },
        }),
      ]),
    );

    // Repeating `sessions:renew` within 6h does not re-seal or emit duplicate upserts.
    const countAfterFirstRenew = pushes.length;
    await t.mutation(api.sessions.renew, { sessionToken: legacyRenewToken });
    await t.finishAllScheduledFunctions(() => {});
    expect(pushes.length).toBe(countAfterFirstRenew);

    // B. Second legacy session calls Phase-1 dual-accept `organizations:accessToken` -> returns JWT AND lazily backfills + syncs to BOTH orgs!
    const issued = await t.action(api.organizations.accessToken, {
      sessionToken: legacyAccessTokenSession,
      organization: "legacy-org-a",
    });
    expect(issued.token.split(".")).toHaveLength(3);
    await t.finishAllScheduledFunctions(() => {});

    const backfilledAccessRow = await present(t.run(({ db }) => db.get(setup.accessSessionId)));
    expect(Option.isSome(Option.fromUndefinedOr(backfilledAccessRow.sealedOrgMaster))).toBe(true);
    expect(Option.fromUndefinedOr(backfilledAccessRow.orgMasterKeyVersion)).toEqual(Option.some(1));

    const accessUpserts = pushes.slice(countAfterFirstRenew);
    expect(accessUpserts).toHaveLength(2);
    expect(accessUpserts.map((push) => push.parsed)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          organization: "legacy-org-a",
          event: {
            kind: "upsert",
            session: expect.objectContaining({
              sessionId: setup.accessSessionId,
              accountId: setup.accountId,
              orgTokenHash: await sha256Hex(await deriveOrgSessionToken(legacyAccessTokenSession, "legacy-org-a")),
            }),
          },
        }),
        expect.objectContaining({
          organization: "legacy-org-b",
          event: {
            kind: "upsert",
            session: expect.objectContaining({
              sessionId: setup.accessSessionId,
              accountId: setup.accountId,
              orgTokenHash: await sha256Hex(await deriveOrgSessionToken(legacyAccessTokenSession, "legacy-org-b")),
            }),
          },
        }),
      ]),
    );
  });

  test("organizationHandoff:claimSessionSyncSetup defers initial snapshot until markDeployed flips awaitingFirstDeploy to false, and organizations:remove cleans sync tables", async () => {
    const t = convexTest(schema, modules);
    registerAccountKeys(t);
    const pushes: Array<RecordedPush> = [];

    restores.push(
      answerRequests(async (request) => {
        const rawBody = await request.text();
        pushes.push({
          url: request.url,
          timestamp: Number(Option.getOrElse(Option.fromNullOr(request.headers.get(SESSION_SYNC_TIMESTAMP_HEADER)), () => "0")),
          signature: Option.getOrElse(Option.fromNullOr(request.headers.get(SESSION_SYNC_SIGNATURE_HEADER)), () => ""),
          rawBody,
          parsed: printedFields(rawBody),
        });
        return Response.json({ ok: true });
      }),
    );

    const creatorToken = "jive_creator_handoff_session";
    const now = Date.now();
    const creatorSealedMaster = await Effect.runPromise(sealWithDeploymentKey(await deriveOrgMaster(creatorToken)));

    const setup = await t.run(async ({ db }) => {
      const creatorId = await db.insert("accounts", { username: "creator", webAuthnUserId: "creator", createdAt: now });
      const creatorSessionId = await db.insert("sessions", {
        accountId: creatorId,
        tokenHash: await sha256Hex(creatorToken),
        origin: "browser",
        createdAt: now,
        expiresAt: now + SESSION_MS,
        sealedOrgMaster: creatorSealedMaster.sealed,
        orgMasterKeyVersion: creatorSealedMaster.keyVersion,
        lastSyncedExpiresAt: now + SESSION_MS,
      });
      const orgId = await db.insert("organizations", {
        name: "launch-org",
        membershipsInitialized: true,
        createdByAccountId: creatorId,
        ownerAccountId: creatorId,
        githubOwner: { id: "42001", login: "creator" },
        awaitingFirstDeploy: true,
        convexServer: { hosting: "selfHosted", url: "https://launch-org.convex.cloud" },
      });
      const boundRepoId = await db.insert("codeRepositories", {
        organizationId: orgId,
        repositoryId: "1001001",
        repositoryOwnerId: "42001",
        owner: "creator",
        name: "launch-org",
      });
      await db.patch(orgId, {
        convexServer: { hosting: "selfHosted", url: "https://launch-org.convex.cloud", codeRepositoryId: boundRepoId },
      });
      await db.insert("organizationMemberships", { organizationId: orgId, accountId: creatorId, role: "owner" });
      return { creatorId, creatorSessionId, orgId, boundRepoId };
    });

    // Security refusals: person session, non-main branch, sibling repo, wrong org name.
    expect(await t.action(api.organizationHandoff.claimSessionSyncSetup, { sessionToken: creatorToken, organization: "launch-org" })).toMatchObject({
      status: "refused",
    });

    const branchSignIn = await t
      .withIdentity(deployIdentityFor({ repositoryId: "1001001", repositoryOwnerId: "42001", owner: "creator", name: "launch-org" }, "refs/heads/dev"))
      .action(api.pipelineSessions.signIn, {});
    if (branchSignIn.status !== "signedIn") throw new Error("expected signedIn");
    expect(
      await t.action(api.organizationHandoff.claimSessionSyncSetup, { sessionToken: branchSignIn.sessionToken, organization: "launch-org" }),
    ).toMatchObject({ status: "refused" });

    const siblingSignIn = await t
      .withIdentity(deployIdentityFor({ repositoryId: "9999999", repositoryOwnerId: "42001", owner: "creator", name: "sibling-repo" }))
      .action(api.pipelineSessions.signIn, {});
    if (siblingSignIn.status !== "signedIn") throw new Error("expected signedIn");
    expect(
      await t.action(api.organizationHandoff.claimSessionSyncSetup, { sessionToken: siblingSignIn.sessionToken, organization: "launch-org" }),
    ).toMatchObject({ status: "refused", reason: expect.stringContaining("bound deploying repository") });

    const boundSignIn = await t
      .withIdentity(deployIdentityFor({ repositoryId: "1001001", repositoryOwnerId: "42001", owner: "creator", name: "launch-org" }))
      .action(api.pipelineSessions.signIn, {});
    if (boundSignIn.status !== "signedIn") throw new Error("expected signedIn");
    expect(await t.action(api.organizationHandoff.claimSessionSyncSetup, { sessionToken: boundSignIn.sessionToken, organization: "other-org" })).toMatchObject({
      status: "refused",
    });

    // Bound repo on `main` claims session sync setup: configures secret, returns creatorAccountId, and DEFERS initial push.
    const claimed = await t.action(api.organizationHandoff.claimSessionSyncSetup, {
      sessionToken: boundSignIn.sessionToken,
      organization: "launch-org",
    });
    expect(claimed.status).toBe("claimed");
    if (claimed.status !== "claimed") throw new Error("expected claimed");
    expect(claimed.organization).toBe("launch-org");
    expect(claimed.syncSecret.startsWith(SESSION_SYNC_SECRET_PREFIX)).toBe(true);
    expect(Option.fromUndefinedOr(claimed.creatorAccountId)).toEqual(Option.some(setup.creatorId));

    await t.finishAllScheduledFunctions(() => {});
    expect(pushes).toHaveLength(0);
    // Heartbeat cron skips orgs whose initial sync has not yet been confirmed.
    expect(await t.mutation(internal.sessionSync.enqueueHeartbeats, {})).toBe(0);

    // Calling markDeployed flips awaitingFirstDeploy -> false and immediately pushes the initial snapshot signed with syncSecret!
    const marked = await t.action(api.organizationHandoff.markDeployed, {
      sessionToken: boundSignIn.sessionToken,
      organization: "launch-org",
    });
    expect(marked).toMatchObject({ status: "recorded", organization: "launch-org", awaitingFirstDeploy: false });
    await t.finishAllScheduledFunctions(() => {});

    expect(pushes).toHaveLength(1);
    const snapshotPush = firstOf(pushes);
    expect(snapshotPush.url).toBe("https://launch-org.convex.site/jive/session-sync");
    expect(
      await verifySessionSyncPush({
        secret: claimed.syncSecret,
        timestamp: snapshotPush.timestamp,
        rawBody: snapshotPush.rawBody,
        signature: snapshotPush.signature,
        now: snapshotPush.timestamp,
      }),
    ).toBe(true);
    expect(snapshotPush.parsed).toMatchObject({
      organization: "launch-org",
      seq: 1,
      event: {
        kind: "snapshot",
        sessions: [
          {
            sessionId: setup.creatorSessionId,
            accountId: setup.creatorId,
            orgTokenHash: await sha256Hex(await deriveOrgSessionToken(creatorToken, "launch-org")),
          },
        ],
      },
    });

    // Repeat markDeployed is idempotent and does not emit a duplicate snapshot.
    await t.action(api.organizationHandoff.markDeployed, {
      sessionToken: boundSignIn.sessionToken,
      organization: "launch-org",
    });
    await t.finishAllScheduledFunctions(() => {});
    expect(pushes).toHaveLength(1);

    // Removing a self-hosted organization deletes its orgSessionSyncState and orgSessionSyncOutbox rows.
    await t.run(async ({ db }) => {
      const repos = await db
        .query("codeRepositories")
        .withIndex("by_organization", (q) => q.eq("organizationId", setup.orgId))
        .take(10);
      for (const repo of repos) await db.delete(repo._id);
      await db.insert("orgSessionSyncOutbox", {
        organizationId: setup.orgId,
        seq: 99,
        event: { kind: "heartbeat" },
        attempts: 0,
        nextAttemptAt: Date.now() + 60_000,
        createdAt: Date.now(),
      });
    });
    await t.mutation(api.organizations.remove, { sessionToken: creatorToken, name: "launch-org" });
    const leftSyncRows = await t.run(async ({ db }) => ({
      states: await db
        .query("orgSessionSyncState")
        .withIndex("by_organization", (q) => q.eq("organizationId", setup.orgId))
        .take(10),
      outbox: await db
        .query("orgSessionSyncOutbox")
        .withIndex("by_organization_and_seq", (q) => q.eq("organizationId", setup.orgId))
        .take(10),
    }));
    expect(leftSyncRows).toEqual({ states: [], outbox: [] });
  });
});
