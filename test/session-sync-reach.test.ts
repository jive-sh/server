import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { Array as Arr, Effect, Option } from "effect";
import { api, internal } from "../convex/_generated/api";
import type { Doc, Id } from "../convex/_generated/dataModel";
import { deriveOrgMaster, deriveOrgSessionToken } from "../convex/model/orgSessionToken";
import { sealWithDeploymentKey } from "../convex/model/sealing";
import { SESSION_ADMIN_REQUIRED } from "../convex/model/sessionAdmins";
import { liveSession, NOT_SIGNED_IN } from "../convex/model/sessions";
import { enqueueOutboxEvent, MOST_MESSAGES_WRITTEN, MOST_ORGANIZATIONS_TOLD } from "../convex/model/sessionSync";
import { sha256Hex } from "../convex/model/tokens";
import schema from "../convex/schema";
import { answerRequests, encodeRole, fieldsOf, firstOf, maybe, nthOf, present, printedFields, refusal, rememberVariables, type Row } from "./support/calls";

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
