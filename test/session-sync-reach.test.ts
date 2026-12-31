import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { convexTest } from "convex-test";
import { Array as Arr, Effect, Option, Schema } from "effect";
import { api, internal } from "../convex/_generated/api";
import type { Doc, Id } from "../convex/_generated/dataModel";
import { deriveOrgMaster, deriveOrgSessionToken } from "../convex/model/orgSessionToken";
import { sealWithDeploymentKey } from "../convex/model/sealing";
import { SESSION_ADMIN_REQUIRED } from "../convex/model/sessionAdmins";
import { liveSession, NOT_SIGNED_IN } from "../convex/model/sessions";
import {
  DELIVERY_IS_LOST_AFTER_MS,
  enqueueOutboxEvent,
  MOST_MEMBERS_A_WALK_STEP_READS,
  MOST_MESSAGES_WRITTEN,
  MOST_ORGANIZATIONS_A_JOB_READS,
  MOST_ORGANIZATIONS_TOLD,
  MOST_SESSIONS_A_SNAPSHOT_CARRIES,
  type SessionSyncOutboxEvent,
} from "../convex/model/sessionSync";
import type { SessionSyncDelivery } from "../convex/model/sessionSyncValues";
import { sha256Hex } from "../convex/model/tokens";
import schema from "../convex/schema";
import {
  answerRequests,
  encodeRole,
  fieldsOf,
  firstOf,
  lastOf,
  maybe,
  nthOf,
  present,
  printedFields,
  refusal,
  rememberVariables,
  type Row,
} from "./support/calls";

/**
 * Every organization an account is in is told of each of its sessions that ends, or the call that ends it is refused and
 * ends nothing. An organization is told of every session that opens, renews or joins it, and of no other organization's.
 * Each transaction runs under Convex's own limits.
 */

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
  "../convex/linkedDevices.ts": () => import("../convex/linkedDevices"),
  "../convex/organizationMemberships.ts": () => import("../convex/organizationMemberships"),
  "../convex/sessionSync.ts": () => import("../convex/sessionSync"),
  "../convex/sessions.ts": () => import("../convex/sessions"),
};

const LATER = Date.now() + 60 * 60_000;
const TIMEOUT = 120_000;

type Message = Doc<"orgSessionSyncOutbox">["event"];

interface Added {
  readonly token: string;
  readonly sessionId: Id<"sessions">;
}

interface Push {
  readonly url: string;
  readonly rawBody: string;
  readonly parsed: Readonly<Record<string, unknown>>;
}

/** Records every push to an organization's server, each answered as delivered. */
function recordPushes(): ReadonlyArray<Push> {
  const pushes: Array<Push> = [];
  restores.push(
    answerRequests(async (request) => {
      const rawBody = await request.text();
      pushes.push({ url: request.url, rawBody, parsed: printedFields(rawBody) });
      return Response.json({ ok: true });
    }),
  );
  return pushes;
}

async function setUp() {
  const t = convexTest({ schema, modules, transactionLimits: true });
  const newAccount = (username: string) => t.run(({ db }) => db.insert("accounts", { username, webAuthnUserId: username, createdAt: 1 }));
  const accountId = await newAccount("owner");

  /**
   * Puts the account in as many new organizations, and answers them in the order its memberships are read. A configured
   * one has session sync set up but no server, so what it is told waits in its outbox; another is told nothing.
   */
  const join = (input: { readonly accountId: Id<"accounts">; readonly count: number; readonly configured: boolean }) =>
    t.run(async ({ db }) => {
      const joined: Array<Id<"organizations">> = [];
      for (const place of Arr.makeBy(input.count, (index) => index)) {
        const organizationId = await db.insert("organizations", { name: `organization-${place}-${crypto.randomUUID()}`, membershipsInitialized: true });
        await db.insert("organizationMemberships", { organizationId, accountId: input.accountId, role: "member" });
        if (input.configured) {
          await db.insert("orgSessionSyncState", { organizationId, nextSeq: 1, lastConfirmedSeq: 0, sealedSyncSecret: "sealed", syncSecretKeyVersion: 1 });
        }
        joined.push(organizationId);
      }
      return joined;
    });

  /** Puts the account in a new organization whose server is at `<name>.convex.cloud`, with session sync set up as a deploy does. */
  const joinReachable = async (input: { readonly accountId: Id<"accounts">; readonly name: string }) => {
    const organizationId = await t.run(async ({ db }) => {
      const id = await db.insert("organizations", {
        name: input.name,
        membershipsInitialized: true,
        convexServer: { hosting: "managed", team: 1, url: `https://${input.name}.convex.cloud` },
      });
      await db.insert("organizationMemberships", { organizationId: id, accountId: input.accountId, role: "member" });
      return id;
    });
    await t.action(internal.sessionSync.configureOrganization, { organizationId });
    await t.finishAllScheduledFunctions(() => {});
    return organizationId;
  };

  /** Adds as many sessions to the account, the last to expire last. */
  const addSessions = async <Field extends keyof Row<"sessions">>(accountId: Id<"accounts">, count: number, fields: Pick<Row<"sessions">, Field>) => {
    const rows = await Promise.all(
      Arr.makeBy(count, (place) => place).map(async (place) => {
        const token = crypto.randomUUID();
        return { token, tokenHash: await sha256Hex(token), expiresAt: LATER + place };
      }),
    );
    return await t.run(async ({ db }) => {
      const added: Array<Added> = [];
      for (const { token, ...row } of rows) {
        added.push({ token, sessionId: await db.insert("sessions", { accountId, origin: "browser", createdAt: 1, ...row, ...fields }) });
      }
      return added;
    });
  };

  /** Adds a session whose organization master is sealed, as each one opened since 0.75.0 has. */
  const addSealedSession = async <Field extends keyof Row<"sessions">>(accountId: Id<"accounts">, fields: Pick<Row<"sessions">, Field>): Promise<Added> => {
    const token = crypto.randomUUID();
    const sealed = await Effect.runPromise(sealWithDeploymentKey(await deriveOrgMaster(token)));
    const tokenHash = await sha256Hex(token);
    const sessionId = await t.run(({ db }) =>
      db.insert("sessions", {
        accountId,
        origin: "browser",
        createdAt: 1,
        tokenHash,
        expiresAt: LATER,
        sealedOrgMaster: sealed.sealed,
        orgMasterKeyVersion: sealed.keyVersion,
        lastSyncedExpiresAt: LATER,
        ...fields,
      }),
    );
    return { token, sessionId };
  };

  const addDevice = (input: { readonly accountId: Id<"accounts">; readonly secretHash: string; readonly sessionAdmin: boolean }) =>
    t.run(({ db }) => db.insert("linkedDevices", { kind: "browser", trusted: false, firstSeenAt: 1, ...input }));

  /** How many of these sessions this server still accepts. */
  const accepted = (sessions: ReadonlyArray<Added>) =>
    t.run(async ({ db }) => (await Promise.all(sessions.map(({ token }) => liveSession(db, token)))).filter(Option.isSome).length);

  /** Every message waiting in an organization's outbox, each outbox in its order. */
  const waiting = () =>
    t.run(async ({ db }) => {
      const rows = await db
        .query("orgSessionSyncOutbox")
        .withIndex("by_organization_and_seq")
        .take(2 * MOST_MESSAGES_WRITTEN);
      return rows.map(({ organizationId, event }) => ({ organizationId, event }));
    });

  return { t, accountId, newAccount, join, joinReachable, addSessions, addSealedSession, addDevice, accepted, waiting };
}

/** What waits in this organization's outbox, in order. */
const toldTo = (messages: ReadonlyArray<{ readonly organizationId: Id<"organizations">; readonly event: Message }>, organizationId: Id<"organizations">) =>
  messages.filter((message) => message.organizationId === organizationId).map(({ event }) => event);

const revokeOf = (sessionId: Id<"sessions">): Message => ({ kind: "revoke", sessionId, revokedAt: expect.any(Number) });

describe("a session that ends", () => {
  test(
    "is told to every organization its account is in, past a hundred",
    async () => {
      const { t, accountId, join, addSessions, accepted, waiting } = await setUp();
      const organizations = await join({ accountId, count: 150, configured: true });
      const unconfigured = firstOf(await join({ accountId, count: 1, configured: false }));
      const sessions = await addSessions(accountId, 2, {});
      const ending = firstOf(sessions);
      await t.mutation(api.sessions.signOut, { sessionToken: ending.token });
      const messages = await waiting();
      expect(organizations.map((organizationId) => toldTo(messages, organizationId))).toEqual(organizations.map(() => [revokeOf(ending.sessionId)]));
      expect(toldTo(messages, unconfigured)).toEqual([]);
      expect(await accepted(sessions)).toBe(1);
    },
    TIMEOUT,
  );

  test(
    "that was its account's last withdraws the account from every organization, in one message each",
    async () => {
      const { t, accountId, join, addSessions, waiting } = await setUp();
      const organizations = await join({ accountId, count: 150, configured: true });
      const last = firstOf(await addSessions(accountId, 1, {}));
      await t.mutation(api.sessions.signOut, { sessionToken: last.token });
      const messages = await waiting();
      expect(organizations.map((organizationId) => toldTo(messages, organizationId))).toEqual(
        organizations.map(() => [{ kind: "revokeAccount", accountId, revokedAt: expect.any(Number) }]),
      );
    },
    TIMEOUT,
  );

  test(
    "is refused, and ends nothing, when its account is in more organizations than one transaction can tell",
    async () => {
      const { t, accountId, join, addSessions, accepted, waiting } = await setUp();
      await join({ accountId, count: MOST_ORGANIZATIONS_TOLD + 1, configured: false });
      const sessions = await addSessions(accountId, 2, {});
      expect(await refusal(t.mutation(api.sessions.signOut, { sessionToken: firstOf(sessions).token }))).toBe(
        `This account is in more than ${MOST_ORGANIZATIONS_TOLD} organizations, too many to tell at once that a session ended, so nothing was done.`,
      );
      expect(await accepted(sessions)).toBe(2);
      expect(await waiting()).toEqual([]);
    },
    TIMEOUT,
  );

  test(
    "with its device tells every organization of each session, up to the most one transaction writes, and one more is refused and ends nothing",
    async () => {
      const { t, accountId, join, addSessions, addDevice, accepted, waiting } = await setUp();
      const organizations = await join({ accountId, count: 250, configured: true });
      const fitting = MOST_MESSAGES_WRITTEN / organizations.length;
      const [busy, busier] = [
        await addDevice({ accountId, secretHash: "busy", sessionAdmin: false }),
        await addDevice({ accountId, secretHash: "busier", sessionAdmin: false }),
      ];
      const ending = await addSessions(accountId, fitting, { deviceId: busy });
      const tooMany = await addSessions(accountId, fitting + 1, { deviceId: busier });
      const staying = await addSessions(accountId, 1, {});

      expect(await t.mutation(api.linkedDevices.signOut, { sessionToken: firstOf(ending).token, deviceId: busy })).toEqual({ sessionsEnded: fitting });
      const told = await waiting();
      expect(told).toHaveLength(MOST_MESSAGES_WRITTEN);
      for (const organizationId of organizations) expect(toldTo(told, organizationId)).toEqual(ending.map(({ sessionId }) => revokeOf(sessionId)));
      expect(await accepted(ending)).toBe(0);

      expect(await refusal(t.mutation(api.linkedDevices.signOut, { sessionToken: firstOf(tooMany).token, deviceId: busier }))).toBe(
        `Ending ${fitting + 1} sessions would take ${(fitting + 1) * organizations.length} messages to ${organizations.length} organizations, more than the ${MOST_MESSAGES_WRITTEN} one transaction can write, so nothing was done.`,
      );
      expect(await accepted([...tooMany, ...staying])).toBe(fitting + 2);
      expect(await waiting()).toHaveLength(MOST_MESSAGES_WRITTEN);
    },
    TIMEOUT,
  );
});

describe("a session that renews", () => {
  test(
    "is told to every organization its account is in, past a hundred",
    async () => {
      const { t, accountId, join, addSessions, waiting } = await setUp();
      const organizations = await join({ accountId, count: 150, configured: true });
      const renewing = firstOf(await addSessions(accountId, 1, { sealedOrgMaster: "sealed", orgMasterKeyVersion: 1, lastSyncedExpiresAt: 0 }));
      await present(t.mutation(api.sessions.renew, { sessionToken: renewing.token }));
      const messages = await waiting();
      expect(organizations.map((organizationId) => toldTo(messages, organizationId))).toEqual(
        organizations.map(() => [{ kind: "upsert", sessionId: renewing.sessionId }]),
      );
    },
    TIMEOUT,
  );

  test(
    "of an account in more organizations than one transaction can tell is told to the first of them, and is never refused",
    async () => {
      const { t, accountId, join, addSessions, waiting } = await setUp();
      const organizations = await join({ accountId, count: MOST_ORGANIZATIONS_TOLD + 1, configured: true });
      const renewing = firstOf(await addSessions(accountId, 1, { sealedOrgMaster: "sealed", orgMasterKeyVersion: 1, lastSyncedExpiresAt: 0 }));
      await present(t.mutation(api.sessions.renew, { sessionToken: renewing.token }));
      const told = new Set((await waiting()).map(({ organizationId }) => organizationId));
      expect(organizations.filter((organizationId) => told.has(organizationId))).toEqual(organizations.slice(0, MOST_ORGANIZATIONS_TOLD));
    },
    TIMEOUT,
  );
});

describe("a user an organization gains", () => {
  test(
    "is told with every live session, past a hundred, and none that is revoked or expired",
    async () => {
      const { t, accountId, newAccount, join, addSessions, waiting } = await setUp();
      const owner = await newAccount("someone-else");
      const organizationId = firstOf(await join({ accountId: owner, count: 1, configured: true }));
      // The revoked sessions expire first, so a read that stops at a hundred finds only them.
      await addSessions(accountId, 120, { revokedAt: 1 });
      await addSessions(accountId, 5, { expiresAt: 1 });
      const live = await addSessions(accountId, 150, { expiresAt: LATER + 10_000 });
      await t.mutation(internal.organizationMemberships.set, { organizationId, accountId, role: "member" });
      expect(toldTo(await waiting(), organizationId)).toEqual(live.map(({ sessionId }) => ({ kind: "upsert", sessionId })));
    },
    TIMEOUT,
  );
});

describe("what ending a session keeps", () => {
  test(
    "who may sign out what: a device itself, a session admin any device of its account, and nobody else",
    async () => {
      const { t, accountId, newAccount, addSessions, addDevice, accepted } = await setUp();
      const [admin, phone, laptop] = [
        await addDevice({ accountId, secretHash: "admin", sessionAdmin: true }),
        await addDevice({ accountId, secretHash: "phone", sessionAdmin: false }),
        await addDevice({ accountId, secretHash: "laptop", sessionAdmin: false }),
      ];
      const stranger = await newAccount("stranger");
      const strangersAdmin = await addDevice({ accountId: stranger, secretHash: "stranger", sessionAdmin: true });
      const [adminSession, phoneSession, laptopSession, strangerSession] = [
        firstOf(await addSessions(accountId, 1, { deviceId: admin })),
        firstOf(await addSessions(accountId, 1, { deviceId: phone })),
        firstOf(await addSessions(accountId, 1, { deviceId: laptop })),
        firstOf(await addSessions(stranger, 1, { deviceId: strangersAdmin })),
      ];

      expect(await refusal(t.mutation(api.linkedDevices.signOut, { sessionToken: strangerSession.token, deviceId: phone }))).toBe(
        "That device is not one of this account's devices.",
      );
      expect(await refusal(t.mutation(api.linkedDevices.signOut, { sessionToken: phoneSession.token, deviceId: laptop }))).toBe(SESSION_ADMIN_REQUIRED);
      expect(await accepted([phoneSession, laptopSession])).toBe(2);

      expect(await t.mutation(api.linkedDevices.signOut, { sessionToken: laptopSession.token, deviceId: laptop })).toEqual({ sessionsEnded: 1 });
      expect(await t.mutation(api.linkedDevices.signOut, { sessionToken: adminSession.token, deviceId: phone })).toEqual({ sessionsEnded: 1 });
      expect(await refusal(t.mutation(api.linkedDevices.signOut, { sessionToken: laptopSession.token, deviceId: laptop }))).toBe(NOT_SIGNED_IN);
      expect(await accepted([phoneSession, laptopSession])).toBe(0);
      expect(await accepted([adminSession, strangerSession])).toBe(2);
    },
    TIMEOUT,
  );

  test(
    "a session that ends is refused by this server at once, before any organization is told",
    async () => {
      const { t, accountId, join, addSessions, accepted, waiting } = await setUp();
      const organizationId = firstOf(await join({ accountId, count: 1, configured: true }));
      const sessions = await addSessions(accountId, 2, {});
      const ending = firstOf(sessions);
      await t.mutation(api.sessions.signOut, { sessionToken: ending.token });
      expect(await maybe(t.mutation(api.sessions.renew, { sessionToken: ending.token }))).toEqual(Option.none());
      expect(await refusal(t.query(api.linkedDevices.list, { sessionToken: ending.token }))).toBe(NOT_SIGNED_IN);
      expect(await accepted(sessions)).toBe(1);
      // The organization has no server to deliver to, so what it is told is still waiting.
      expect(toldTo(await waiting(), organizationId)).toEqual([revokeOf(ending.sessionId)]);
    },
    TIMEOUT,
  );

  test(
    "an expired or revoked session is never sent to an organization as live",
    async () => {
      const pushes = recordPushes();
      const { t, accountId, joinReachable, addSealedSession } = await setUp();
      const live = await addSealedSession(accountId, {});
      const revoked = await addSealedSession(accountId, { revokedAt: 1 });
      const expired = await addSealedSession(accountId, { expiresAt: 1 });
      const organizationId = await joinReachable({ accountId, name: "acme-org" });
      expect(pushes.map(({ parsed }) => fieldsOf(parsed["event"]))).toEqual([
        { kind: "snapshot", sessions: [expect.objectContaining({ sessionId: live.sessionId })] },
      ]);

      // An update queued for each, as a sign-in or renewal before it ended would have.
      await t.run(async ({ db }) => {
        for (const { sessionId } of [revoked, expired]) {
          await enqueueOutboxEvent({ db, maybeScheduler: Option.none() }, organizationId, { kind: "upsert", sessionId });
        }
        // Due now, whichever clock the drain reads.
        const queued = await db
          .query("orgSessionSyncOutbox")
          .withIndex("by_organization_and_seq", (q) => q.eq("organizationId", organizationId))
          .take(10);
        for (const row of queued) await db.patch(row._id, { nextAttemptAt: 0 });
      });
      await t.action(internal.sessionSync.drainOrganization, { organizationId });
      expect(pushes.slice(1).map(({ parsed }) => fieldsOf(parsed["event"]))).toEqual([revokeOf(revoked.sessionId), revokeOf(expired.sessionId)]);
    },
    TIMEOUT,
  );

  test(
    "a removed user's sessions are withdrawn from that organization, and from no other",
    async () => {
      const { t, accountId, join, addSessions, accepted, waiting } = await setUp();
      const organizations = await join({ accountId, count: 2, configured: true });
      const [leaving, staying] = [firstOf(organizations), nthOf(organizations, 1)];
      const sessions = await addSessions(accountId, 1, {});
      await t.mutation(internal.organizationMemberships.set, { organizationId: leaving, accountId, ...encodeRole({ role: Option.none() }) });
      const messages = await waiting();
      expect(toldTo(messages, leaving)).toEqual([{ kind: "revokeAccount", accountId, revokedAt: expect.any(Number) }]);
      expect(toldTo(messages, staying)).toEqual([]);
      expect(await accepted(sessions)).toBe(1);
    },
    TIMEOUT,
  );

  test(
    "no organization is told of another organization's users or their sessions",
    async () => {
      const pushes = recordPushes();
      const { t, accountId, newAccount, joinReachable, addSessions, addSealedSession } = await setUp();
      const other = await newAccount("other");
      const renewing = await addSealedSession(accountId, { lastSyncedExpiresAt: 0 });
      const ending = await addSealedSession(other, {});
      // A live session with no sealed master, which no organization is sent, so ending the other one sends `revoke`.
      await addSessions(other, 1, {});
      await joinReachable({ accountId, name: "alpha-org" });
      await joinReachable({ accountId: other, name: "beta-org" });

      await present(t.mutation(api.sessions.renew, { sessionToken: renewing.token }));
      await t.mutation(api.sessions.signOut, { sessionToken: ending.token });
      await t.finishAllScheduledFunctions(() => {});

      const toAlpha = pushes.filter(({ url }) => url === "https://alpha-org.convex.site/jive/session-sync");
      const toBeta = pushes.filter(({ url }) => url === "https://beta-org.convex.site/jive/session-sync");
      const alphaHash = await sha256Hex(await deriveOrgSessionToken(renewing.token, "alpha-org"));
      expect(toAlpha.length + toBeta.length).toBe(pushes.length);
      expect(toAlpha.map(({ parsed }) => fieldsOf(parsed["event"]))).toEqual([
        { kind: "snapshot", sessions: [expect.objectContaining({ sessionId: renewing.sessionId, accountId })] },
        { kind: "upsert", session: expect.objectContaining({ sessionId: renewing.sessionId, orgTokenHash: alphaHash }) },
      ]);
      expect(toBeta.map(({ parsed }) => fieldsOf(parsed["event"]))).toEqual([
        { kind: "snapshot", sessions: [expect.objectContaining({ sessionId: ending.sessionId, accountId: other })] },
        revokeOf(ending.sessionId),
      ]);
      for (const { rawBody } of toAlpha) for (const foreign of ["beta-org", other, ending.sessionId]) expect(rawBody).not.toContain(foreign);
      for (const { rawBody } of toBeta) for (const foreign of ["alpha-org", accountId, renewing.sessionId]) expect(rawBody).not.toContain(foreign);
    },
    TIMEOUT,
  );
});

type TestConvex = Awaited<ReturnType<typeof setUp>>["t"];

/** Records every push an organization's server accepts. While `isDown` says so, given how many it accepted, it answers 503 and records nothing. */
function recordAcceptedPushes(isDown: (accepted: number) => boolean): ReadonlyArray<Push> {
  const pushes: Array<Push> = [];
  restores.push(
    answerRequests(async (request) => {
      const rawBody = await request.text();
      if (isDown(pushes.length)) return new Response("down", { status: 503 });
      pushes.push({ url: request.url, rawBody, parsed: printedFields(rawBody) });
      return Response.json({ ok: true });
    }),
  );
  return pushes;
}

/** A sealed organization master, as each session opened since 0.75.0 has, for sessions that share it. */
async function sealedMaster() {
  const sealed = await Effect.runPromise(sealWithDeploymentKey(await deriveOrgMaster(crypto.randomUUID())));
  return { sealedOrgMaster: sealed.sealed, orgMasterKeyVersion: sealed.keyVersion };
}

/** As many new accounts, each with one live session with these fields. */
const addUsers = <Field extends keyof Row<"sessions">>(t: TestConvex, count: number, fields: Pick<Row<"sessions">, Field>) =>
  t.run(async ({ db }) => {
    const users: Array<{ readonly accountId: Id<"accounts">; readonly sessionId: Id<"sessions"> }> = [];
    for (const place of Arr.makeBy(count, (index) => index)) {
      const accountId = await db.insert("accounts", { username: `user-${place}`, webAuthnUserId: `user-${place}`, createdAt: 1 });
      const sessionId = await db.insert("sessions", { accountId, origin: "browser", createdAt: 1, tokenHash: `token-${place}`, expiresAt: LATER, ...fields });
      users.push({ accountId, sessionId });
    }
    return users;
  });

/** A new organization with these members, whose server is at `<name>.convex.cloud`, with session sync set up and nothing sent to it yet. */
async function organizationWith(
  t: TestConvex,
  input: { readonly name: string; readonly members: ReadonlyArray<Id<"accounts">> },
): Promise<Id<"organizations">> {
  const organizationId = await t.run(async ({ db }) => {
    const id = await db.insert("organizations", {
      name: input.name,
      membershipsInitialized: true,
      convexServer: { hosting: "managed", team: 1, url: `https://${input.name}.convex.cloud` },
    });
    for (const accountId of input.members) await db.insert("organizationMemberships", { organizationId: id, accountId, role: "member" });
    return id;
  });
  await t.action(internal.sessionSync.configureOrganization, { organizationId, deferInitialSync: true });
  return organizationId;
}

/** Queues a snapshot for the organization, as its first deploy does, and answers its place in the outbox. Nothing delivers it yet. */
async function queueSnapshot(t: TestConvex, organizationId: Id<"organizations">): Promise<Id<"orgSessionSyncOutbox">> {
  await t.run(({ db }) => enqueueOutboxEvent({ db, maybeScheduler: Option.none() }, organizationId, { kind: "snapshot" }));
  const snapshot = await present(
    t.run(({ db }) =>
      db
        .query("orgSessionSyncOutbox")
        .withIndex("by_organization_and_seq", (q) => q.eq("organizationId", organizationId))
        .first(),
    ),
  );
  return snapshot._id;
}

/** Delivers the organization's outbox, everything in it due now, until it is empty or the organization's server refuses a push. */
async function deliver(t: TestConvex, organizationId: Id<"organizations">): Promise<void> {
  await t.run(async ({ db }) => {
    const queued = await db
      .query("orgSessionSyncOutbox")
      .withIndex("by_organization_and_seq", (q) => q.eq("organizationId", organizationId))
      .take(4 * MOST_SESSIONS_A_SNAPSHOT_CARRIES);
    for (const row of queued) await db.patch(row._id, { nextAttemptAt: 0 });
  });
  await t.action(internal.sessionSync.drainOrganization, { organizationId });
  await t.finishAllScheduledFunctions(() => {});
}

const SyncedSession = Schema.Struct({ sessionId: Schema.String, accountId: Schema.String });

/** A push as the organization's server reads it, with the fields these tests look at. */
const decodeDelivered = Schema.decodeUnknownSync(
  Schema.Struct({
    seq: Schema.Number,
    event: Schema.Union([
      Schema.Struct({ kind: Schema.Literal("upsert"), session: SyncedSession }),
      Schema.Struct({ kind: Schema.Literal("revoke"), sessionId: Schema.String }),
      Schema.Struct({ kind: Schema.Literal("revokeAccount"), accountId: Schema.String }),
      Schema.Struct({ kind: Schema.Literal("heartbeat") }),
      Schema.Struct({ kind: Schema.Literal("snapshot"), sessions: Schema.Array(SyncedSession) }),
    ]),
  }),
);

const eventsOf = (pushes: ReadonlyArray<Push>) => pushes.map(({ parsed }) => decodeDelivered(parsed).event);

/**
 * The sessions an organization holds once it applied these pushes in the order they came, as `_applyEvent` of
 * jive-abstract-organization (0.91.0) does: a push whose `seq` isn't past the last one applied is ignored, a snapshot drops
 * every session it doesn't carry, and a revoked session is never added again.
 */
function heldBy(pushes: ReadonlyArray<Push>): ReadonlyArray<string> {
  const held = new Map<string, string>();
  const revoked = new Set<string>();
  const add = ({ sessionId, accountId }: typeof SyncedSession.Type) => {
    if (!revoked.has(sessionId)) held.set(sessionId, accountId);
  };
  const revoke = (sessionId: string) => {
    held.delete(sessionId);
    revoked.add(sessionId);
  };
  let lastSeq = 0;
  for (const { parsed } of pushes) {
    const { seq, event } = decodeDelivered(parsed);
    if (seq <= lastSeq) continue;
    lastSeq = seq;
    if (event.kind === "upsert") {
      add(event.session);
    } else if (event.kind === "revoke") {
      revoke(event.sessionId);
    } else if (event.kind === "revokeAccount") {
      for (const [sessionId, accountId] of held) if (accountId === event.accountId) revoke(sessionId);
    } else if (event.kind === "snapshot") {
      held.clear();
      for (const session of event.sessions) add(session);
    }
  }
  return [...held.keys()].sort();
}

/** Every session these pushes sent as live, in a snapshot or an `upsert`. */
const sentAsLive = (pushes: ReadonlyArray<Push>): ReadonlySet<string> =>
  new Set(
    eventsOf(pushes).flatMap((event) =>
      event.kind === "snapshot" ? event.sessions.map(({ sessionId }) => sessionId) : event.kind === "upsert" ? [event.session.sessionId] : [],
    ),
  );

const idsOf = (sessions: ReadonlyArray<{ readonly sessionId: Id<"sessions"> }>): Array<string> => sessions.map(({ sessionId }) => sessionId).sort();

describe("a snapshot", () => {
  test(
    "brings a user's live session past sixty that ended, and none of those",
    async () => {
      const pushes = recordPushes();
      const { t, accountId, addSessions } = await setUp();
      const sealed = await sealedMaster();
      // The ended sessions expire first, so a read that stops at fifty finds only them.
      const ended = [...(await addSessions(accountId, 60, { ...sealed, revokedAt: 1 })), ...(await addSessions(accountId, 5, { ...sealed, expiresAt: 1 }))];
      const live = await addSessions(accountId, 1, { ...sealed, expiresAt: LATER + 10_000 });
      const organizationId = await organizationWith(t, { name: "acme-org", members: [accountId] });
      await queueSnapshot(t, organizationId);
      await deliver(t, organizationId);
      expect(heldBy(pushes)).toEqual(idsOf(live));
      expect([...sentAsLive(pushes)].filter((sessionId) => idsOf(ended).includes(sessionId))).toEqual([]);
    },
    TIMEOUT,
  );

  test(
    "brings every user of an organization with 250",
    async () => {
      const pushes = recordPushes();
      const { t } = await setUp();
      const users = await addUsers(t, 250, await sealedMaster());
      const organizationId = await organizationWith(t, { name: "acme-org", members: users.map(({ accountId }) => accountId) });
      await queueSnapshot(t, organizationId);
      await deliver(t, organizationId);
      expect(heldBy(pushes)).toEqual(idsOf(users));
    },
    TIMEOUT,
  );

  test(
    `carries ${MOST_SESSIONS_A_SNAPSHOT_CARRIES} sessions, and a user's live sessions past them follow it as upserts, each once`,
    async () => {
      const pushes = recordPushes();
      const { t, accountId, addSessions } = await setUp();
      const live = await addSessions(accountId, MOST_SESSIONS_A_SNAPSHOT_CARRIES + 5, await sealedMaster());
      const organizationId = await organizationWith(t, { name: "acme-org", members: [accountId] });
      await queueSnapshot(t, organizationId);
      await deliver(t, organizationId);
      const told = eventsOf(pushes);
      expect(told.map(({ kind }) => kind)).toEqual(["snapshot", ...Arr.makeBy(5, (): "upsert" => "upsert")]);
      expect(told.flatMap((event) => (event.kind === "snapshot" ? [event.sessions.length] : []))).toEqual([MOST_SESSIONS_A_SNAPSHOT_CARRIES]);
      expect(told.flatMap((event) => (event.kind === "upsert" ? [event.session.sessionId] : [])).sort()).toEqual(
        idsOf(live.slice(MOST_SESSIONS_A_SNAPSHOT_CARRIES)),
      );
      expect(heldBy(pushes)).toEqual(idsOf(live));
    },
    TIMEOUT,
  );

  test(
    `brings the live sessions of members past the ${MOST_MEMBERS_A_WALK_STEP_READS} one step reads`,
    async () => {
      const pushes = recordPushes();
      const { t, addSessions } = await setUp();
      const sealed = await sealedMaster();
      const members = await t.run(async ({ db }) => {
        const added: Array<Id<"accounts">> = [];
        for (const place of Arr.makeBy(MOST_MEMBERS_A_WALK_STEP_READS + 50, (index) => index)) {
          added.push(await db.insert("accounts", { username: `member-${place}`, webAuthnUserId: `member-${place}`, createdAt: 1 }));
        }
        return added;
      });
      // A step reads members in the order of their account ids. These have a live session: the first, and the last five.
      const byId = [...members].sort();
      const live: Array<Added> = [];
      for (const member of [firstOf(byId), ...byId.slice(-5)]) live.push(...(await addSessions(member, 1, sealed)));
      const organizationId = await organizationWith(t, { name: "acme-org", members });
      await queueSnapshot(t, organizationId);
      await deliver(t, organizationId);
      expect(eventsOf(pushes).map(({ kind }) => kind)).toEqual(["snapshot", ...Arr.makeBy(5, (): "upsert" => "upsert")]);
      expect(heldBy(pushes)).toEqual(idsOf(live));
    },
    TIMEOUT,
  );

  test(
    "a session that ends between the snapshot and the rest is never sent as live, and ends there too",
    async () => {
      const outage = { fromAccepted: Number.POSITIVE_INFINITY };
      const pushes = recordAcceptedPushes((accepted) => accepted >= outage.fromAccepted);
      const { t, accountId, addSessions } = await setUp();
      const sessions = await addSessions(accountId, MOST_SESSIONS_A_SNAPSHOT_CARRIES + 2, await sealedMaster());
      const [carried, firstPast, secondPast] = [firstOf(sessions), nthOf(sessions, MOST_SESSIONS_A_SNAPSHOT_CARRIES), lastOf(sessions)];
      const organizationId = await organizationWith(t, { name: "acme-org", members: [accountId] });
      const outboxId = await queueSnapshot(t, organizationId);
      // A delivery fixed what the snapshot carries, and stopped there.
      expect(await t.mutation(internal.sessionSync.queueSnapshotRest, { organizationId, outboxId })).toBe("more");
      await t.mutation(api.sessions.signOut, { sessionToken: carried.token });
      await t.mutation(api.sessions.signOut, { sessionToken: firstPast.token });
      // The next queues the rest and delivers the snapshot, and the organization's server is down for what follows it.
      outage.fromAccepted = 1;
      await deliver(t, organizationId);
      expect(eventsOf(pushes).map(({ kind }) => kind)).toEqual(["snapshot"]);
      await t.mutation(api.sessions.signOut, { sessionToken: secondPast.token });
      outage.fromAccepted = Number.POSITIVE_INFINITY;
      await deliver(t, organizationId);

      const ended = idsOf([carried, firstPast, secondPast]);
      expect([...sentAsLive(pushes)].filter((sessionId) => ended.includes(sessionId))).toEqual([]);
      expect(heldBy(pushes)).toEqual(idsOf(sessions).filter((sessionId) => !ended.includes(sessionId)));
    },
    TIMEOUT,
  );

  test(
    "a delivery that fails part-way sends the same snapshot again, and queues its rest once",
    async () => {
      const outage = { down: true };
      const pushes = recordAcceptedPushes(() => outage.down);
      const { t, accountId, addSessions, waiting } = await setUp();
      const sessions = await addSessions(accountId, MOST_SESSIONS_A_SNAPSHOT_CARRIES + 3, await sealedMaster());
      const [carried, past] = [sessions.slice(0, MOST_SESSIONS_A_SNAPSHOT_CARRIES), sessions.slice(MOST_SESSIONS_A_SNAPSHOT_CARRIES)];
      const organizationId = await organizationWith(t, { name: "acme-org", members: [accountId] });
      const outboxId = await queueSnapshot(t, organizationId);
      // A delivery fixed what the snapshot carries, and stopped there.
      expect(await t.mutation(internal.sessionSync.queueSnapshotRest, { organizationId, outboxId })).toBe("more");
      // The next queues the rest, and the organization's server refuses the snapshot.
      expect(await t.action(internal.sessionSync.drainOrganization, { organizationId })).toEqual({ delivered: 0, failed: true });
      const queued: Array<Message> = [
        { kind: "snapshot", contents: { sessionIds: carried.map(({ sessionId }) => sessionId), rest: { kind: "queued" } } },
        ...past.map(({ sessionId }): Message => ({ kind: "upsert", sessionId })),
      ];
      expect(toldTo(await waiting(), organizationId)).toEqual(queued);
      expect(await t.mutation(internal.sessionSync.queueSnapshotRest, { organizationId, outboxId })).toBe("queued");
      expect(toldTo(await waiting(), organizationId)).toEqual(queued);

      outage.down = false;
      await deliver(t, organizationId);
      const snapshots = eventsOf(pushes).flatMap((event) => (event.kind === "snapshot" ? [event.sessions.map(({ sessionId }) => sessionId).sort()] : []));
      expect(snapshots.length).toBeGreaterThan(0);
      for (const snapshot of snapshots) expect(snapshot).toEqual(idsOf(carried));
      expect(heldBy(pushes)).toEqual(idsOf(sessions));
      expect(toldTo(await waiting(), organizationId)).toEqual([]);
    },
    TIMEOUT,
  );
});

/** Holds this process's clock at the present, and answers how to read it and move it on. */
function holdClock() {
  const held = { now: Date.now() };
  setSystemTime(held.now);
  restores.push(() => setSystemTime());
  return {
    now: () => held.now,
    advance: (milliseconds: number) => {
      held.now += milliseconds;
      setSystemTime(held.now);
    },
  };
}

interface AnsweredPush extends Push {
  readonly accepted: boolean;
}

/** Records every push to an organization's server. The servers `isDown` names answer 503. */
function recordAnsweredPushes(isDown: (url: string) => boolean): ReadonlyArray<AnsweredPush> {
  const pushes: Array<AnsweredPush> = [];
  restores.push(
    answerRequests(async (request) => {
      const rawBody = await request.text();
      const accepted = !isDown(request.url);
      pushes.push({ url: request.url, rawBody, parsed: printedFields(rawBody), accepted });
      return accepted ? Response.json({ ok: true }) : new Response("down", { status: 503 });
    }),
  );
  return pushes;
}

/** The pushes to the server of the organization with this name, at `<name>.convex.cloud`. */
const pushesTo = <Pushed extends Push>(pushes: ReadonlyArray<Pushed>, name: string): ReadonlyArray<Pushed> =>
  pushes.filter(({ url }) => url === `https://${name}.convex.site/jive/session-sync`);

/** Queues messages for the organization as a delivery that was lost leaves them: nothing is under way to deliver them. */
const queueLost = (t: TestConvex, organizationId: Id<"organizations">, events: ReadonlyArray<SessionSyncOutboxEvent>) =>
  t.run(async ({ db }) => {
    for (const event of events) await enqueueOutboxEvent({ db, maybeScheduler: Option.none() }, organizationId, event);
  });

/** The first message waiting for the organization. Fails the test when none is. */
const headOf = (t: TestConvex, organizationId: Id<"organizations">) =>
  present(
    t.run(({ db }) =>
      db
        .query("orgSessionSyncOutbox")
        .withIndex("by_organization_and_seq", (q) => q.eq("organizationId", organizationId))
        .first(),
    ),
  );

/** Makes everything waiting for the organization due now, whichever clock a delivery reads. */
const makeDue = (t: TestConvex, organizationId: Id<"organizations">) =>
  t.run(async ({ db }) => {
    const queued = await db
      .query("orgSessionSyncOutbox")
      .withIndex("by_organization_and_seq", (q) => q.eq("organizationId", organizationId))
      .take(100);
    for (const row of queued) await db.patch(row._id, { nextAttemptAt: 0 });
  });

/**
 * Organizations with these names, whose servers are at `<name>.convex.cloud`, with session sync set up as before 0.81.0:
 * no delivery recorded. Each last confirmed a push at `lastConfirmedSyncAt`.
 */
async function organizationsFromBefore081(
  t: TestConvex,
  input: { readonly names: ReadonlyArray<string>; readonly lastConfirmedSyncAt: number },
): Promise<ReadonlyArray<Id<"organizations">>> {
  const sealed = await Effect.runPromise(sealWithDeploymentKey(crypto.randomUUID()));
  return await t.run(async ({ db }) => {
    const added: Array<Id<"organizations">> = [];
    for (const name of input.names) {
      const organizationId = await db.insert("organizations", {
        name,
        membershipsInitialized: true,
        convexServer: { hosting: "managed", team: 1, url: `https://${name}.convex.cloud` },
      });
      await db.insert("orgSessionSyncState", {
        organizationId,
        nextSeq: 1,
        lastConfirmedSeq: 1,
        lastConfirmedSyncAt: input.lastConfirmedSyncAt,
        sealedSyncSecret: sealed.sealed,
        syncSecretKeyVersion: sealed.keyVersion,
      });
      added.push(organizationId);
    }
    return added;
  });
}

describe("a delivery", () => {
  test(
    "goes on with a message queued while it runs, which reaches the organization right after",
    async () => {
      const pushes: Array<Push> = [];
      const gate = { holdsNextPush: false };
      const pushStarted = Promise.withResolvers<void>();
      const pushMayEnd = Promise.withResolvers<void>();
      restores.push(
        answerRequests(async (request) => {
          const rawBody = await request.text();
          pushes.push({ url: request.url, rawBody, parsed: printedFields(rawBody) });
          if (gate.holdsNextPush) {
            gate.holdsNextPush = false;
            pushStarted.resolve();
            await pushMayEnd.promise;
          }
          return Response.json({ ok: true });
        }),
      );
      const { t, accountId, joinReachable, addSealedSession, waiting } = await setUp();
      await addSealedSession(accountId, {});
      const ending = await addSealedSession(accountId, {});
      const organizationId = await joinReachable({ accountId, name: "acme-org" });
      await queueLost(t, organizationId, [{ kind: "heartbeat" }]);
      await makeDue(t, organizationId);

      gate.holdsNextPush = true;
      const delivering = t.action(internal.sessionSync.drainOrganization, { organizationId });
      await pushStarted.promise;
      // A sign-out while the heartbeat is pushed queues a `revoke` behind it, and starts no delivery of its own.
      await t.mutation(api.sessions.signOut, { sessionToken: ending.token });
      pushMayEnd.resolve();
      expect(await delivering).toEqual({ delivered: 1, failed: false });
      await t.finishAllScheduledFunctions(() => {});

      expect(eventsOf(pushes.slice(1))).toEqual([{ kind: "heartbeat" }, { kind: "revoke", sessionId: ending.sessionId }]);
      expect(toldTo(await waiting(), organizationId)).toEqual([]);
    },
    TIMEOUT,
  );

  test(
    "that was lost is started again within two minutes, while an organization out of reach has sixty messages waiting",
    async () => {
      const clock = holdClock();
      const pushes = recordAnsweredPushes((url) => url.startsWith("https://down-org."));
      const { t, accountId, addSessions } = await setUp();
      const down = await organizationWith(t, { name: "down-org", members: [] });
      const acme = await organizationWith(t, { name: "acme-org", members: [accountId] });
      // Sixty messages wait for the organization out of reach. Its first push fails, so it backs off.
      await queueLost(
        t,
        down,
        Arr.makeBy(60, (): SessionSyncOutboxEvent => ({ kind: "heartbeat" })),
      );
      await makeDue(t, down);
      expect(await t.action(internal.sessionSync.drainOrganization, { organizationId: down })).toEqual({ delivered: 0, failed: true });
      // A sign-out for the other one, whose delivery is lost.
      const ending = firstOf(await addSessions(accountId, 1, {}));
      await queueLost(t, acme, [{ kind: "revoke", sessionId: ending.sessionId, revokedAt: clock.now() }]);

      clock.advance(2 * 60_000);
      await t.mutation(internal.sessionSync.resumeStalledDeliveries, {});
      await t.finishAllScheduledFunctions(() => {});
      expect(eventsOf(pushesTo(pushes, "acme-org"))).toEqual([{ kind: "revoke", sessionId: ending.sessionId }]);
    },
    TIMEOUT,
  );

  test(
    `that was lost is started again past the ${MOST_ORGANIZATIONS_A_JOB_READS} organizations one run reads, all of them out of reach`,
    async () => {
      const clock = holdClock();
      const pushes = recordAnsweredPushes((url) => url.startsWith("https://down-"));
      const { t, accountId, addSessions } = await setUp();
      const outOfReach = await organizationsFromBefore081(t, {
        names: Arr.makeBy(MOST_ORGANIZATIONS_A_JOB_READS + 10, (place) => `down-${place}`),
        lastConfirmedSyncAt: clock.now(),
      });
      await t.run(async ({ db }) => {
        for (const organizationId of outOfReach) await enqueueOutboxEvent({ db, maybeScheduler: Option.none() }, organizationId, { kind: "heartbeat" });
      });
      const acme = await organizationWith(t, { name: "acme-org", members: [accountId] });
      const ending = firstOf(await addSessions(accountId, 1, {}));
      await queueLost(t, acme, [{ kind: "revoke", sessionId: ending.sessionId, revokedAt: clock.now() }]);

      clock.advance(2 * 60_000);
      await t.mutation(internal.sessionSync.resumeStalledDeliveries, {});
      await t.finishAllScheduledFunctions(() => {});
      expect(eventsOf(pushesTo(pushes, "acme-org"))).toEqual([{ kind: "revoke", sessionId: ending.sessionId }]);
      // Each organization out of reach was tried again, and backs off now, so the next run reads none of them.
      expect(new Set(pushes.filter(({ accepted }) => !accepted).map(({ url }) => url)).size).toBe(outOfReach.length);
      expect(await t.mutation(internal.sessionSync.resumeStalledDeliveries, {})).toBe(0);
    },
    TIMEOUT,
  );

  test(
    "to an organization out of reach keeps its backoff, and the jobs push to it no more often",
    async () => {
      const clock = holdClock();
      const pushes = recordAnsweredPushes((url) => url.startsWith("https://down-org."));
      const { t } = await setUp();
      const down = await organizationWith(t, { name: "down-org", members: [] });
      await queueLost(t, down, [{ kind: "heartbeat" }]);
      await t.run(async ({ db }) => {
        // It last confirmed a push long ago, and failed five times, so its next retry waits the longest backoff, a minute.
        const state = await present(
          db
            .query("orgSessionSyncState")
            .withIndex("by_organization", (q) => q.eq("organizationId", down))
            .unique(),
        );
        await db.patch(state._id, { lastConfirmedSeq: 1, lastConfirmedSyncAt: clock.now() - 10 * 60_000 });
        const head = await present(
          db
            .query("orgSessionSyncOutbox")
            .withIndex("by_organization_and_seq", (q) => q.eq("organizationId", down))
            .first(),
        );
        await db.patch(head._id, { attempts: 5, nextAttemptAt: 0 });
      });
      expect(await t.action(internal.sessionSync.drainOrganization, { organizationId: down })).toEqual({ delivered: 0, failed: true });
      const runJobs = async () => ({
        restarted: await t.mutation(internal.sessionSync.resumeStalledDeliveries, {}),
        heartbeats: await t.mutation(internal.sessionSync.enqueueHeartbeats, {}),
      });
      expect(await runJobs()).toEqual({ restarted: 0, heartbeats: 0 });

      // Its retry is due a minute after the push failed, and until a minute past that it is left to run.
      clock.advance(60_000 + DELIVERY_IS_LOST_AFTER_MS - 1_000);
      expect(await runJobs()).toEqual({ restarted: 0, heartbeats: 0 });
      await t.finishInProgressScheduledFunctions();
      expect(pushesTo(pushes, "down-org")).toHaveLength(1);

      // Then it is taken as lost: one more push, after which the backoff is still a minute.
      clock.advance(2_000);
      expect(await runJobs()).toEqual({ restarted: 1, heartbeats: 0 });
      await t.finishAllScheduledFunctions(() => {});
      expect(pushesTo(pushes, "down-org")).toHaveLength(2);
      const head = await headOf(t, down);
      expect(head.attempts).toBe(7);
      expect(head.nextAttemptAt).toBeGreaterThanOrEqual(clock.now() + 60_000);
    },
    TIMEOUT,
  );
});

describe("heartbeats", () => {
  test(
    `reach every idle organization, past the ${MOST_ORGANIZATIONS_A_JOB_READS} one run reads, and none with a delivery due`,
    async () => {
      const { t, waiting } = await setUp();
      const lastConfirmedSyncAt = Date.now() - 3 * 60_000;
      const added = await t.run(async ({ db }) => {
        const add = async (name: string, delivery: SessionSyncDelivery) => {
          const organizationId = await db.insert("organizations", { name, membershipsInitialized: true });
          await db.insert("orgSessionSyncState", {
            organizationId,
            nextSeq: 1,
            lastConfirmedSeq: 1,
            lastConfirmedSyncAt,
            sealedSyncSecret: "sealed",
            syncSecretKeyVersion: 1,
            delivery,
          });
          return organizationId;
        };
        const idle: Array<Id<"organizations">> = [];
        for (const place of Arr.makeBy(MOST_ORGANIZATIONS_A_JOB_READS + 10, (index) => index)) idle.push(await add(`idle-${place}`, { kind: "idle" }));
        const due: Array<Id<"organizations">> = [];
        for (const place of Arr.makeBy(5, (index) => index)) due.push(await add(`due-${place}`, { kind: "due", at: Date.now() }));
        return { idle, due };
      });

      expect(await t.mutation(internal.sessionSync.enqueueHeartbeats, {})).toBe(MOST_ORGANIZATIONS_A_JOB_READS);
      await t.finishAllScheduledFunctions(() => {});
      const told = await waiting();
      expect(added.idle.map((organizationId) => toldTo(told, organizationId))).toEqual(added.idle.map(() => [{ kind: "heartbeat" }]));
      expect(added.due.flatMap((organizationId) => toldTo(told, organizationId))).toEqual([]);
    },
    TIMEOUT,
  );
});

describe("an organization from before 0.81.0, with no deploy step run", () => {
  test(
    "gets its heartbeat on the first run when idle, and records its delivery, so it is read as old no more",
    async () => {
      const pushes = recordPushes();
      const { t } = await setUp();
      const stale = firstOf(await organizationsFromBefore081(t, { names: ["stale-org"], lastConfirmedSyncAt: Date.now() - 3 * 60_000 }));
      const fresh = firstOf(await organizationsFromBefore081(t, { names: ["fresh-org"], lastConfirmedSyncAt: Date.now() }));
      expect(await t.mutation(internal.sessionSync.enqueueHeartbeats, {})).toBe(1);
      await t.finishAllScheduledFunctions(() => {});
      expect(eventsOf(pushesTo(pushes, "stale-org"))).toEqual([{ kind: "heartbeat" }]);
      expect(pushesTo(pushes, "fresh-org")).toEqual([]);
      const deliveries = await t.run(async ({ db }) =>
        Promise.all(
          [stale, fresh].map(async (organizationId) => {
            const state = await present(
              db
                .query("orgSessionSyncState")
                .withIndex("by_organization", (q) => q.eq("organizationId", organizationId))
                .unique(),
            );
            return Option.fromUndefinedOr(state.delivery);
          }),
        ),
      );
      expect(deliveries).toEqual([Option.some({ kind: "idle" }), Option.some({ kind: "idle" })]);
    },
    TIMEOUT,
  );

  test(
    "with a lost message waiting has it delivered by the first run of the lost-delivery job",
    async () => {
      const pushes = recordPushes();
      const { t, accountId, addSessions } = await setUp();
      const acme = firstOf(await organizationsFromBefore081(t, { names: ["acme-org"], lastConfirmedSyncAt: Date.now() }));
      const ending = firstOf(await addSessions(accountId, 1, {}));
      await t.run(({ db }) =>
        db.insert("orgSessionSyncOutbox", {
          organizationId: acme,
          seq: 1,
          event: { kind: "revoke", sessionId: ending.sessionId, revokedAt: 1 },
          attempts: 0,
          nextAttemptAt: 0,
          createdAt: 0,
        }),
      );
      expect(await t.mutation(internal.sessionSync.resumeStalledDeliveries, {})).toBe(1);
      await t.finishAllScheduledFunctions(() => {});
      expect(eventsOf(pushesTo(pushes, "acme-org"))).toEqual([{ kind: "revoke", sessionId: ending.sessionId }]);
      expect(await t.mutation(internal.sessionSync.resumeStalledDeliveries, {})).toBe(0);
    },
    TIMEOUT,
  );
});
