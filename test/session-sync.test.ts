import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { defineSchema, queryGeneric } from "convex/server";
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
  "../convex/keychain.ts": () => import("../convex/keychain"),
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

const SnapshotEventSchema = Schema.Struct({
  event: Schema.Struct({
    kind: Schema.Literal("snapshot"),
    sessions: Schema.Array(Schema.Record(Schema.String, Schema.Unknown)),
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
            passkeys: [{ credentialId: "cred-owner", publicKey: "pk" }],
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
          passkeys: [],
        },
      },
    });
    const decodedAddEvent = Schema.decodeUnknownSync(UpsertEventSchema)(addPush.parsed);
    expect(Object.keys(decodedAddEvent.event.session).sort()).toEqual(["accountId", "deviceId", "expiresAt", "orgTokenHash", "passkeys", "sessionId"]);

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
  });

  test("sessions:renew syncs a pre-existing session to every organization without another sign-in", async () => {
    const t = convexTest(schema, modules);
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
      return { accountId, deviceId, renewSessionId, orgA, orgB };
    });

    // The initial snapshots omit the session until renewal seals its organization master.
    await t.action(internal.sessionSync.configureOrganization, { organizationId: setup.orgA });
    await t.action(internal.sessionSync.configureOrganization, { organizationId: setup.orgB });
    await t.finishAllScheduledFunctions(() => {});
    expect(pushes).toHaveLength(2);
    expect(fieldsOf(firstOf(pushes).parsed["event"])).toEqual({ kind: "snapshot", sessions: [] });
    expect(fieldsOf(nthOf(pushes, 1).parsed["event"])).toEqual({ kind: "snapshot", sessions: [] });

    // One renewal must send each organization its own session hash.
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

describe("passkey sync to organizations", () => {
  test("syncs public passkeys on snapshot, upsert, passkey add, and passkey remove across member orgs only", async () => {
    const t = convexTest(schema, modules);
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

    const aliceToken1 = "jive_alice_session_1";
    const aliceToken2 = "jive_alice_session_2";
    const now = Date.now();
    const aliceMaster1 = await Effect.runPromise(sealWithDeploymentKey(await deriveOrgMaster(aliceToken1)));
    const aliceMaster2 = await Effect.runPromise(sealWithDeploymentKey(await deriveOrgMaster(aliceToken2)));

    const setup = await t.run(async ({ db }) => {
      const aliceId = await db.insert("accounts", { username: "alice", webAuthnUserId: "alice", createdAt: now });
      const bobId = await db.insert("accounts", { username: "bob", webAuthnUserId: "bob", createdAt: now });
      const pk1 = await db.insert("passkeys", {
        accountId: aliceId,
        credentialId: "cred-alice-1",
        publicKey: "cose-alice-1",
        name: "MacBook Pro",
        lastUsedAt: now,
        createdAt: now,
      });
      await db.insert("passkeys", {
        accountId: bobId,
        credentialId: "cred-bob-1",
        publicKey: "cose-bob-1",
        createdAt: now,
      });
      const aliceSession1 = await db.insert("sessions", {
        accountId: aliceId,
        tokenHash: await sha256Hex(aliceToken1),
        origin: "browser",
        passkeyId: pk1,
        createdAt: now,
        expiresAt: now + SESSION_MS,
        sealedOrgMaster: aliceMaster1.sealed,
        orgMasterKeyVersion: aliceMaster1.keyVersion,
        lastSyncedExpiresAt: now + SESSION_MS,
      });
      const orgA = await db.insert("organizations", {
        name: "org-a",
        membershipsInitialized: true,
        convexServer: { hosting: "managed", team: 1, url: "https://org-a.convex.cloud" },
      });
      const orgB = await db.insert("organizations", {
        name: "org-b",
        membershipsInitialized: true,
        convexServer: { hosting: "managed", team: 1, url: "https://org-b.convex.cloud" },
      });
      const orgOther = await db.insert("organizations", {
        name: "org-other",
        membershipsInitialized: true,
        convexServer: { hosting: "managed", team: 1, url: "https://org-other.convex.cloud" },
      });
      await db.insert("organizationMemberships", { organizationId: orgA, accountId: aliceId, role: "owner" });
      await db.insert("organizationMemberships", { organizationId: orgB, accountId: aliceId, role: "member" });
      await db.insert("organizationMemberships", { organizationId: orgOther, accountId: bobId, role: "owner" });
      return { aliceId, bobId, pk1, aliceSession1, orgA, orgB, orgOther };
    });

    const secretA = (await t.action(internal.sessionSync.configureOrganization, { organizationId: setup.orgA })).syncSecret;
    await t.action(internal.sessionSync.configureOrganization, { organizationId: setup.orgB });
    await t.action(internal.sessionSync.configureOrganization, { organizationId: setup.orgOther });
    await t.finishAllScheduledFunctions(() => {});

    // 1. Snapshot includes Alice's public passkeys on org-a and org-b, with zero private metadata or roles.
    const snapshotsA = pushes.filter((push) => push.url === "https://org-a.convex.site/jive/session-sync");
    const snapshotsB = pushes.filter((push) => push.url === "https://org-b.convex.site/jive/session-sync");
    const snapshotsOther = pushes.filter((push) => push.url === "https://org-other.convex.site/jive/session-sync");
    expect(snapshotsA).toHaveLength(1);
    expect(snapshotsB).toHaveLength(1);
    expect(snapshotsOther).toHaveLength(1);
    for (const push of [firstOf(snapshotsA), firstOf(snapshotsB)]) {
      expect(push.rawBody).not.toContain("MacBook Pro");
      expect(push.rawBody).not.toContain("cred-bob-1");
      expect(push.rawBody).not.toContain('"role"');
      expect(push.parsed).toMatchObject({
        event: {
          kind: "snapshot",
          sessions: [
            {
              sessionId: setup.aliceSession1,
              accountId: setup.aliceId,
              passkeys: [{ credentialId: "cred-alice-1", publicKey: "cose-alice-1" }],
            },
          ],
        },
      });
    }

    // 2. Session upsert includes Alice's public passkeys.
    const countBeforeUpsert = pushes.length;
    await t.mutation(internal.auth.openSession, {
      accountId: setup.aliceId,
      passkeyId: setup.pk1,
      tokenHash: await sha256Hex(aliceToken2),
      sealedOrgMaster: aliceMaster2.sealed,
      orgMasterKeyVersion: aliceMaster2.keyVersion,
    });
    await t.finishAllScheduledFunctions(() => {});
    const upsertPushes = pushes.slice(countBeforeUpsert);
    expect(upsertPushes).toHaveLength(2);
    for (const push of upsertPushes) {
      expect(push.parsed).toMatchObject({
        event: {
          kind: "upsert",
          session: {
            accountId: setup.aliceId,
            passkeys: [{ credentialId: "cred-alice-1", publicKey: "cose-alice-1" }],
          },
        },
      });
    }

    // 3. Adding a second passkey emits signed `syncPasskeys` to both org-a and org-b, and never to org-other.
    const countBeforeAdd = pushes.length;
    await t.mutation(internal.auth.attachPasskey, {
      sessionToken: aliceToken1,
      authorizedBy: setup.pk1,
      phoneLink: false,
      credentialId: "cred-alice-2",
      publicKey: "cose-alice-2",
      name: "Pixel 10",
    });
    await t.finishAllScheduledFunctions(() => {});
    const addPasskeyPushes = pushes.slice(countBeforeAdd);
    expect(addPasskeyPushes.map((push) => push.url).sort()).toEqual([
      "https://org-a.convex.site/jive/session-sync",
      "https://org-b.convex.site/jive/session-sync",
    ]);
    for (const push of addPasskeyPushes) {
      expect(push.rawBody).not.toContain("Pixel 10");
      expect(push.rawBody).not.toContain('"role"');
      expect(push.parsed).toMatchObject({
        event: {
          kind: "syncPasskeys",
          accountId: setup.aliceId,
          passkeys: [
            { credentialId: "cred-alice-1", publicKey: "cose-alice-1" },
            { credentialId: "cred-alice-2", publicKey: "cose-alice-2" },
          ],
        },
      });
    }
    const pushToA = firstOf(addPasskeyPushes.filter((push) => push.url === "https://org-a.convex.site/jive/session-sync"));
    expect(
      await verifySessionSyncPush({
        secret: secretA,
        timestamp: pushToA.timestamp,
        rawBody: pushToA.rawBody,
        signature: pushToA.signature,
        now: pushToA.timestamp,
      }),
    ).toBe(true);

    // 4. Removing the first passkey revokes its other session AND emits `syncPasskeys` with only the remaining passkey.
    const pk2 = await present(
      t.run(({ db }) =>
        db
          .query("passkeys")
          .withIndex("by_credential_id", (q) => q.eq("credentialId", "cred-alice-2"))
          .unique(),
      ),
    );
    const countBeforeRemove = pushes.length;
    const detached = await t.mutation(internal.keychain.detachPasskey, {
      sessionToken: aliceToken1,
      passkeyId: setup.pk1,
      authorizedBy: pk2._id,
    });
    expect(detached).toEqual({ sessionsEnded: 1 });
    await t.finishAllScheduledFunctions(() => {});

    const removePushes = pushes.slice(countBeforeRemove);
    for (const url of ["https://org-a.convex.site/jive/session-sync", "https://org-b.convex.site/jive/session-sync"]) {
      const orgEvents = removePushes.filter((push) => push.url === url).map((push) => fieldsOf(push.parsed["event"]));
      expect(orgEvents).toEqual([
        { kind: "revoke", sessionId: expect.any(String), revokedAt: expect.any(Number) },
        {
          kind: "syncPasskeys",
          accountId: setup.aliceId,
          passkeys: [{ credentialId: "cred-alice-2", publicKey: "cose-alice-2" }],
        },
      ]);
    }
    expect(removePushes.filter((push) => push.url === "https://org-other.convex.site/jive/session-sync")).toEqual([]);
  });

  test("handles older organizations rejecting syncPasskeys with HTTP 400 without stalling the outbox, while retrying transient 503 failures", async () => {
    const t = convexTest(schema, modules);
    const pushes: Array<RecordedPush> = [];
    let failSyncPasskeysWithStatus = 400;

    restores.push(
      answerRequests(async (request) => {
        const rawBody = await request.text();
        const parsed = printedFields(rawBody);
        pushes.push({
          url: request.url,
          timestamp: Number(Option.getOrElse(Option.fromNullOr(request.headers.get(SESSION_SYNC_TIMESTAMP_HEADER)), () => "0")),
          signature: Option.getOrElse(Option.fromNullOr(request.headers.get(SESSION_SYNC_SIGNATURE_HEADER)), () => ""),
          rawBody,
          parsed,
        });
        const event = fieldsOf(parsed["event"]);
        if (event["kind"] === "syncPasskeys" && failSyncPasskeysWithStatus !== 200) {
          return new Response(JSON.stringify({ error: "Malformed session sync envelope." }), { status: failSyncPasskeysWithStatus });
        }
        return Response.json({ ok: true });
      }),
    );

    const token1 = "jive_legacy_org_token_1";
    const token2 = "jive_legacy_org_token_2";
    const now = Date.now();
    const master1 = await Effect.runPromise(sealWithDeploymentKey(await deriveOrgMaster(token1)));
    const master2 = await Effect.runPromise(sealWithDeploymentKey(await deriveOrgMaster(token2)));

    const setup = await t.run(async ({ db }) => {
      const accountId = await db.insert("accounts", { username: "alice", webAuthnUserId: "alice", createdAt: now });
      const pk1 = await db.insert("passkeys", { accountId, credentialId: "cred-1", publicKey: "cose-1", createdAt: now });
      await db.insert("sessions", {
        accountId,
        tokenHash: await sha256Hex(token1),
        origin: "browser",
        passkeyId: pk1,
        createdAt: now,
        expiresAt: now + SESSION_MS,
        sealedOrgMaster: master1.sealed,
        orgMasterKeyVersion: master1.keyVersion,
        lastSyncedExpiresAt: now + SESSION_MS,
      });
      const orgId = await db.insert("organizations", {
        name: "legacy-org",
        membershipsInitialized: true,
        convexServer: { hosting: "managed", team: 1, url: "https://legacy-org.convex.cloud" },
      });
      await db.insert("organizationMemberships", { organizationId: orgId, accountId, role: "owner" });
      return { accountId, pk1, orgId };
    });

    await t.action(internal.sessionSync.configureOrganization, { organizationId: setup.orgId });
    await t.finishAllScheduledFunctions(() => {});
    const stateAfterSnapshot = await present(
      t.run(({ db }) =>
        db
          .query("orgSessionSyncState")
          .withIndex("by_organization", (q) => q.eq("organizationId", setup.orgId))
          .unique(),
      ),
    );
    expect(stateAfterSnapshot.lastConfirmedSeq).toBe(1);

    // Older org (< 0.97.0) returns HTTP 400 for `syncPasskeys`. Outbox must drop it without advancing confirmation
    // state or stalling subsequent events.
    await t.mutation(internal.auth.attachPasskey, {
      sessionToken: token1,
      authorizedBy: setup.pk1,
      phoneLink: false,
      credentialId: "cred-2",
      publicKey: "cose-2",
    });
    await t.finishAllScheduledFunctions(() => {});

    const after400 = await t.run(async ({ db }) => ({
      outbox: await db
        .query("orgSessionSyncOutbox")
        .withIndex("by_organization_and_seq", (q) => q.eq("organizationId", setup.orgId))
        .take(10),
      state: await present(
        db
          .query("orgSessionSyncState")
          .withIndex("by_organization", (q) => q.eq("organizationId", setup.orgId))
          .unique(),
      ),
    }));
    expect(after400.outbox).toEqual([]);
    expect(after400.state.lastConfirmedSeq).toBe(1);
    expect(Option.fromUndefinedOr(after400.state.lastConfirmedSyncAt)).toEqual(Option.fromUndefinedOr(stateAfterSnapshot.lastConfirmedSyncAt));
    expect(Option.fromUndefinedOr(after400.state.delivery)).toEqual(Option.some({ kind: "idle" }));

    // A subsequent upsert (seq 3) delivers immediately with both passkeys attached.
    await t.mutation(internal.auth.openSession, {
      accountId: setup.accountId,
      passkeyId: setup.pk1,
      tokenHash: await sha256Hex(token2),
      sealedOrgMaster: master2.sealed,
      orgMasterKeyVersion: master2.keyVersion,
    });
    await t.finishAllScheduledFunctions(() => {});
    expect(lastOf(pushes).parsed).toMatchObject({
      seq: 3,
      event: {
        kind: "upsert",
        session: {
          accountId: setup.accountId,
          passkeys: [
            { credentialId: "cred-1", publicKey: "cose-1" },
            { credentialId: "cred-2", publicKey: "cose-2" },
          ],
        },
      },
    });
    const stateAfterUpsert = await present(
      t.run(({ db }) =>
        db
          .query("orgSessionSyncState")
          .withIndex("by_organization", (q) => q.eq("organizationId", setup.orgId))
          .unique(),
      ),
    );
    expect(stateAfterUpsert.lastConfirmedSeq).toBe(3);

    // Transient HTTP 503 on `syncPasskeys` MUST still retry rather than drop.
    failSyncPasskeysWithStatus = 503;
    await t.mutation(internal.auth.attachPasskey, {
      sessionToken: token1,
      authorizedBy: setup.pk1,
      phoneLink: false,
      credentialId: "cred-3",
      publicKey: "cose-3",
    });
    await t.finishAllScheduledFunctions(() => {});

    const stillQueued = await t.run(async ({ db }) =>
      db
        .query("orgSessionSyncOutbox")
        .withIndex("by_organization_and_seq", (q) => q.eq("organizationId", setup.orgId))
        .take(10),
    );
    expect(stillQueued).toHaveLength(1);
    expect(firstOf(stillQueued).attempts).toBe(1);
    expect(firstOf(stillQueued).event).toEqual({ kind: "syncPasskeys", accountId: setup.accountId });

    // Once the org recovers (200), retry delivers `syncPasskeys` cleanly.
    failSyncPasskeysWithStatus = 200;
    await t.run(async ({ db }) => {
      for (const row of stillQueued) await db.patch(row._id, { nextAttemptAt: 0 });
    });
    expect(await t.action(internal.sessionSync.drainOrganization, { organizationId: setup.orgId })).toEqual({ delivered: 1, failed: false });
    await t.finishAllScheduledFunctions(() => {});
    expect(lastOf(pushes).parsed).toMatchObject({
      event: {
        kind: "syncPasskeys",
        accountId: setup.accountId,
        passkeys: [
          { credentialId: "cred-1", publicKey: "cose-1" },
          { credentialId: "cred-2", publicKey: "cose-2" },
          { credentialId: "cred-3", publicKey: "cose-3" },
        ],
      },
    });
  });

  test("skips syncPasskeys without leaking credentials when the account is no longer a member", async () => {
    const t = convexTest(schema, modules);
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

    const now = Date.now();
    const setup = await t.run(async ({ db }) => {
      const accountId = await db.insert("accounts", { username: "former", webAuthnUserId: "former", createdAt: now });
      await db.insert("passkeys", { accountId, credentialId: "cred-former", publicKey: "cose-former", createdAt: now });
      const orgId = await db.insert("organizations", {
        name: "strict-org",
        membershipsInitialized: true,
        convexServer: { hosting: "managed", team: 1, url: "https://strict-org.convex.cloud" },
      });
      return { accountId, orgId };
    });

    await t.action(internal.sessionSync.configureOrganization, { organizationId: setup.orgId, deferInitialSync: true });
    await t.run(async ({ db }) => {
      await db.insert("orgSessionSyncOutbox", {
        organizationId: setup.orgId,
        seq: 1,
        event: { kind: "syncPasskeys", accountId: setup.accountId },
        attempts: 0,
        nextAttemptAt: 0,
        createdAt: now,
      });
    });

    expect(await t.action(internal.sessionSync.drainOrganization, { organizationId: setup.orgId })).toEqual({ delivered: 0, failed: false });
    expect(pushes).toEqual([]);
    const remaining = await t.run(({ db }) =>
      db
        .query("orgSessionSyncOutbox")
        .withIndex("by_organization_and_seq", (q) => q.eq("organizationId", setup.orgId))
        .take(10),
    );
    expect(remaining).toEqual([]);
  });
});

describe("deviceName propagation on sessionSync upsert and snapshot", () => {
  test("includes optional deviceName (preferring nickname over osName) on snapshot and upsert, and omits it when absent or unavailable", async () => {
    const t = convexTest(schema, modules);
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

    const nicknamedToken = "jive_device_name_nicknamed";
    const osNamedToken = "jive_device_name_os_named";
    const unnamedToken = "jive_device_name_unnamed";
    const deletedDeviceToken = "jive_device_name_deleted_device";
    const noDeviceToken = "jive_device_name_none";
    const memberToken = "jive_device_name_member";
    const now = Date.now();
    const sealToken = async (token: string) => Effect.runPromise(sealWithDeploymentKey(await deriveOrgMaster(token)));
    const nicknamedMaster = await sealToken(nicknamedToken);
    const osNamedMaster = await sealToken(osNamedToken);
    const unnamedMaster = await sealToken(unnamedToken);
    const deletedDeviceMaster = await sealToken(deletedDeviceToken);
    const noDeviceMaster = await sealToken(noDeviceToken);
    const memberMaster = await sealToken(memberToken);

    const setup = await t.run(async ({ db }) => {
      const ownerId = await db.insert("accounts", { username: "owner", webAuthnUserId: "owner", createdAt: now });
      const memberId = await db.insert("accounts", { username: "member", webAuthnUserId: "member", createdAt: now });

      const nicknamedDeviceId = await db.insert("linkedDevices", {
        accountId: ownerId,
        kind: "computer",
        nickname: "Work Laptop",
        osName: "Alex's MacBook Pro",
        trusted: true,
        firstSeenAt: now,
      });
      const osNamedDeviceId = await db.insert("linkedDevices", {
        accountId: ownerId,
        kind: "phone",
        osName: "Pixel 10 Pro",
        trusted: false,
        firstSeenAt: now,
      });
      const unnamedDeviceId = await db.insert("linkedDevices", {
        accountId: ownerId,
        kind: "browser",
        trusted: false,
        firstSeenAt: now,
      });
      const deletedDeviceId = await db.insert("linkedDevices", {
        accountId: ownerId,
        kind: "phone",
        osName: "Old Phone",
        trusted: false,
        firstSeenAt: now,
      });
      await db.delete(deletedDeviceId);
      const memberDeviceId = await db.insert("linkedDevices", {
        accountId: memberId,
        kind: "computer",
        osName: "Member Workstation",
        trusted: true,
        firstSeenAt: now,
      });

      const nicknamedSessionId = await db.insert("sessions", {
        accountId: ownerId,
        tokenHash: await sha256Hex(nicknamedToken),
        origin: "signInRequest",
        deviceId: nicknamedDeviceId,
        createdAt: now,
        expiresAt: now + SESSION_MS,
        sealedOrgMaster: nicknamedMaster.sealed,
        orgMasterKeyVersion: nicknamedMaster.keyVersion,
        lastSyncedExpiresAt: now + SESSION_MS,
      });
      const osNamedSessionId = await db.insert("sessions", {
        accountId: ownerId,
        tokenHash: await sha256Hex(osNamedToken),
        origin: "browser",
        deviceId: osNamedDeviceId,
        createdAt: now,
        expiresAt: now + SESSION_MS,
        sealedOrgMaster: osNamedMaster.sealed,
        orgMasterKeyVersion: osNamedMaster.keyVersion,
        lastSyncedExpiresAt: now + SESSION_MS,
      });
      const unnamedSessionId = await db.insert("sessions", {
        accountId: ownerId,
        tokenHash: await sha256Hex(unnamedToken),
        origin: "browser",
        deviceId: unnamedDeviceId,
        createdAt: now,
        expiresAt: now + SESSION_MS,
        sealedOrgMaster: unnamedMaster.sealed,
        orgMasterKeyVersion: unnamedMaster.keyVersion,
        lastSyncedExpiresAt: now + SESSION_MS,
      });
      const deletedDeviceSessionId = await db.insert("sessions", {
        accountId: ownerId,
        tokenHash: await sha256Hex(deletedDeviceToken),
        origin: "browser",
        deviceId: deletedDeviceId,
        createdAt: now,
        expiresAt: now + SESSION_MS,
        sealedOrgMaster: deletedDeviceMaster.sealed,
        orgMasterKeyVersion: deletedDeviceMaster.keyVersion,
        lastSyncedExpiresAt: now + SESSION_MS,
      });
      const noDeviceSessionId = await db.insert("sessions", {
        accountId: ownerId,
        tokenHash: await sha256Hex(noDeviceToken),
        origin: "browser",
        createdAt: now,
        expiresAt: now + SESSION_MS,
        sealedOrgMaster: noDeviceMaster.sealed,
        orgMasterKeyVersion: noDeviceMaster.keyVersion,
        lastSyncedExpiresAt: now + SESSION_MS,
      });
      const memberSessionId = await db.insert("sessions", {
        accountId: memberId,
        tokenHash: await sha256Hex(memberToken),
        origin: "signInRequest",
        deviceId: memberDeviceId,
        createdAt: now,
        expiresAt: now + SESSION_MS,
        sealedOrgMaster: memberMaster.sealed,
        orgMasterKeyVersion: memberMaster.keyVersion,
        lastSyncedExpiresAt: now + SESSION_MS,
      });

      const orgId = await db.insert("organizations", {
        name: "device-names-org",
        membershipsInitialized: true,
        convexServer: { hosting: "managed", team: 1, url: "https://device-names-org.convex.cloud" },
      });
      await db.insert("organizationMemberships", { organizationId: orgId, accountId: ownerId, role: "owner" });
      return {
        ownerId,
        memberId,
        nicknamedDeviceId,
        osNamedDeviceId,
        unnamedDeviceId,
        deletedDeviceId,
        memberDeviceId,
        nicknamedSessionId,
        osNamedSessionId,
        unnamedSessionId,
        deletedDeviceSessionId,
        noDeviceSessionId,
        memberSessionId,
        orgId,
      };
    });

    // 1. Initial snapshot carries deviceName when present (preferring nickname over osName) and omits it when absent.
    await t.action(internal.sessionSync.configureOrganization, { organizationId: setup.orgId });
    await t.finishAllScheduledFunctions(() => {});

    expect(pushes).toHaveLength(1);
    const snapshot = Schema.decodeUnknownSync(SnapshotEventSchema)(firstOf(pushes).parsed);
    const snapshotById = new Map(snapshot.event.sessions.map((session) => [String(session["sessionId"]), session]));
    expect(snapshotById.size).toBe(5);

    const snapNicknamed = Option.getOrThrow(Option.fromUndefinedOr(snapshotById.get(setup.nicknamedSessionId)));
    expect(snapNicknamed).toMatchObject({ deviceId: setup.nicknamedDeviceId, deviceName: "Work Laptop" });
    expect(Object.keys(snapNicknamed).sort()).toEqual(["accountId", "deviceId", "deviceName", "expiresAt", "orgTokenHash", "passkeys", "sessionId"]);

    const snapOsNamed = Option.getOrThrow(Option.fromUndefinedOr(snapshotById.get(setup.osNamedSessionId)));
    expect(snapOsNamed).toMatchObject({ deviceId: setup.osNamedDeviceId, deviceName: "Pixel 10 Pro" });
    expect(Object.keys(snapOsNamed).sort()).toEqual(["accountId", "deviceId", "deviceName", "expiresAt", "orgTokenHash", "passkeys", "sessionId"]);

    const snapUnnamed = Option.getOrThrow(Option.fromUndefinedOr(snapshotById.get(setup.unnamedSessionId)));
    expect(snapUnnamed).toMatchObject({ deviceId: setup.unnamedDeviceId });
    expect(Object.keys(snapUnnamed).sort()).toEqual(["accountId", "deviceId", "expiresAt", "orgTokenHash", "passkeys", "sessionId"]);

    const snapDeletedDevice = Option.getOrThrow(Option.fromUndefinedOr(snapshotById.get(setup.deletedDeviceSessionId)));
    expect(snapDeletedDevice).toMatchObject({ deviceId: setup.deletedDeviceId });
    expect(Object.keys(snapDeletedDevice).sort()).toEqual(["accountId", "deviceId", "expiresAt", "orgTokenHash", "passkeys", "sessionId"]);

    const snapNoDevice = Option.getOrThrow(Option.fromUndefinedOr(snapshotById.get(setup.noDeviceSessionId)));
    expect(Object.keys(snapNoDevice).sort()).toEqual(["accountId", "expiresAt", "orgTokenHash", "passkeys", "sessionId"]);

    // 2. Member add emits upsert carrying osName as deviceName.
    await t.mutation(api.organizationMemberships.add, { sessionToken: nicknamedToken, name: "device-names-org", username: "member", role: "member" });
    await t.finishAllScheduledFunctions(() => {});
    expect(pushes).toHaveLength(2);
    const memberUpsert = Schema.decodeUnknownSync(UpsertEventSchema)(lastOf(pushes).parsed);
    expect(memberUpsert.event.session).toMatchObject({
      sessionId: setup.memberSessionId,
      accountId: setup.memberId,
      deviceId: setup.memberDeviceId,
      deviceName: "Member Workstation",
    });
    expect(Object.keys(memberUpsert.event.session).sort()).toEqual([
      "accountId",
      "deviceId",
      "deviceName",
      "expiresAt",
      "orgTokenHash",
      "passkeys",
      "sessionId",
    ]);

    // 3. Coarse renewal upserts reflect updated nickname, fallback to osName when cleared, and omit deviceName on unnamed/missing devices.
    await t.mutation(api.linkedDevices.rename, { sessionToken: nicknamedToken, deviceId: setup.nicknamedDeviceId, name: "Studio Mac" });
    await t.run(({ db }) => db.patch(setup.nicknamedSessionId, { lastSyncedExpiresAt: Date.now() + SESSION_MS - COARSE_RENEWAL_SYNC_MS - 1_000 }));
    await t.mutation(api.sessions.renew, { sessionToken: nicknamedToken });
    await t.finishAllScheduledFunctions(() => {});
    const renamedUpsert = Schema.decodeUnknownSync(UpsertEventSchema)(lastOf(pushes).parsed);
    expect(renamedUpsert.event.session).toMatchObject({
      sessionId: setup.nicknamedSessionId,
      deviceId: setup.nicknamedDeviceId,
      deviceName: "Studio Mac",
    });

    await t.mutation(api.linkedDevices.rename, { sessionToken: nicknamedToken, deviceId: setup.nicknamedDeviceId, name: "" });
    await t.run(({ db }) => db.patch(setup.nicknamedSessionId, { lastSyncedExpiresAt: Date.now() + SESSION_MS - COARSE_RENEWAL_SYNC_MS - 1_000 }));
    await t.mutation(api.sessions.renew, { sessionToken: nicknamedToken });
    await t.finishAllScheduledFunctions(() => {});
    const clearedUpsert = Schema.decodeUnknownSync(UpsertEventSchema)(lastOf(pushes).parsed);
    expect(clearedUpsert.event.session).toMatchObject({
      sessionId: setup.nicknamedSessionId,
      deviceId: setup.nicknamedDeviceId,
      deviceName: "Alex's MacBook Pro",
    });

    await t.run(({ db }) => db.patch(setup.unnamedSessionId, { lastSyncedExpiresAt: Date.now() + SESSION_MS - COARSE_RENEWAL_SYNC_MS - 1_000 }));
    await t.mutation(api.sessions.renew, { sessionToken: unnamedToken });
    await t.finishAllScheduledFunctions(() => {});
    const unnamedUpsert = Schema.decodeUnknownSync(UpsertEventSchema)(lastOf(pushes).parsed);
    expect(unnamedUpsert.event.session).toMatchObject({
      sessionId: setup.unnamedSessionId,
      deviceId: setup.unnamedDeviceId,
    });
    expect(Object.keys(unnamedUpsert.event.session).sort()).toEqual(["accountId", "deviceId", "expiresAt", "orgTokenHash", "passkeys", "sessionId"]);

    await t.run(({ db }) => db.patch(setup.deletedDeviceSessionId, { lastSyncedExpiresAt: Date.now() + SESSION_MS - COARSE_RENEWAL_SYNC_MS - 1_000 }));
    await t.mutation(api.sessions.renew, { sessionToken: deletedDeviceToken });
    await t.finishAllScheduledFunctions(() => {});
    const deletedUpsert = Schema.decodeUnknownSync(UpsertEventSchema)(lastOf(pushes).parsed);
    expect(deletedUpsert.event.session).toMatchObject({
      sessionId: setup.deletedDeviceSessionId,
      deviceId: setup.deletedDeviceId,
    });
    expect(Object.keys(deletedUpsert.event.session).sort()).toEqual(["accountId", "deviceId", "expiresAt", "orgTokenHash", "passkeys", "sessionId"]);

    await t.run(({ db }) => db.patch(setup.noDeviceSessionId, { lastSyncedExpiresAt: Date.now() + SESSION_MS - COARSE_RENEWAL_SYNC_MS - 1_000 }));
    await t.mutation(api.sessions.renew, { sessionToken: noDeviceToken });
    await t.finishAllScheduledFunctions(() => {});
    const noDeviceUpsert = Schema.decodeUnknownSync(UpsertEventSchema)(lastOf(pushes).parsed);
    expect(Object.keys(noDeviceUpsert.event.session).sort()).toEqual(["accountId", "expiresAt", "orgTokenHash", "passkeys", "sessionId"]);
  });
});
