import { describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { Array as Arr, Option } from "effect";
import { api, internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { approvalRegistrations } from "../convex/model/approvalDevices";
import { MOST_DOCUMENTS } from "../convex/model/documents";
import { forgetDevice, isSessionAdmin, joinDevices } from "../convex/model/linkedDevices";
import { organizationsForMember } from "../convex/model/organizationMembership";
import { ownedRepositoryNamed } from "../convex/model/organizationOwner";
import { githubUsesOfAccount } from "../convex/model/systemConnections";
import { sha256Hex } from "../convex/model/tokens";
import schema from "../convex/schema";
import { firstOf, lastOf, present, refusal, type Row } from "./support/calls";

/**
 * What acts on every row of an account, a device or an organization acts on every one, however many there are: ending
 * access, listing who has it, and deciding who keeps it. What a transaction can't hold is refused whole, never done in part.
 * A count the deploy prints reads every row a page at a time, so it is whole however many there are.
 */

const modules = {
  "../convex/_generated/api.js": () => import("../convex/_generated/api.js"),
  "../convex/accounts.ts": () => import("../convex/accounts"),
  "../convex/appCrashReports.ts": () => import("../convex/appCrashReports"),
  "../convex/auth.ts": () => import("../convex/auth"),
  "../convex/keychain.ts": () => import("../convex/keychain"),
  "../convex/linkedDevices.ts": () => import("../convex/linkedDevices"),
  "../convex/machines.ts": () => import("../convex/machines"),
  "../convex/organizationMemberships.ts": () => import("../convex/organizationMemberships"),
  "../convex/organizations.ts": () => import("../convex/organizations"),
  "../convex/sessions.ts": () => import("../convex/sessions"),
};

const LATER = Date.now() + 60 * 60_000;
const TIMEOUT = 120_000;

type Fields<Table extends "sessions" | "linkedDevices", Field extends keyof Row<Table>> = Pick<Row<Table>, Field>;

/** An account whose caller is signed in on a session admin with the passkey `kept`; its other passkey is `removed`. */
async function setUp(documentsWritten = 16_000) {
  const t = convexTest({ schema, modules, transactionLimits: { documentsWritten } });
  const ids = await t.run(async ({ db }) => {
    const accountId = await db.insert("accounts", { username: "owner", webAuthnUserId: "owner", createdAt: 1 });
    return {
      accountId,
      kept: await db.insert("passkeys", { accountId, credentialId: "kept", publicKey: "key", createdAt: 1 }),
      removed: await db.insert("passkeys", { accountId, credentialId: "removed", publicKey: "key", createdAt: 1 }),
    };
  });
  const { accountId } = ids;
  /** Adds as many devices, each named by its place. */
  const addDevices = <Field extends keyof Row<"linkedDevices">>(count: number, fieldsOf: (place: number) => Fields<"linkedDevices", Field>) =>
    t.run(async ({ db }) => {
      const added: Array<Id<"linkedDevices">> = [];
      for (const place of Arr.makeBy(count, (index) => index))
        added.push(await db.insert("linkedDevices", { accountId, kind: "browser", trusted: false, firstSeenAt: 1, sessionAdmin: false, ...fieldsOf(place) }));
      return added;
    });
  /** Adds as many sessions, the last to expire last, and answers their tokens. */
  const addSessions = async <Field extends keyof Row<"sessions">>(count: number, fields: Fields<"sessions", Field>) => {
    const tokens = Arr.makeBy(count, () => crypto.randomUUID());
    const rows = await Promise.all(tokens.map(async (token, place) => ({ tokenHash: await sha256Hex(token), expiresAt: LATER + place })));
    await t.run(async ({ db }) => {
      for (const row of rows) await db.insert("sessions", { accountId, origin: "browser", createdAt: 1, ...row, ...fields });
    });
    return tokens;
  };
  const admin = lastOf(await addDevices(1, () => ({ secretHash: "admin", sessionAdmin: true })));
  const sessionToken = lastOf(await addSessions(1, { deviceId: admin, passkeyId: ids.kept }));
  /** How many of these tokens a call is still accepted with. */
  const accepted = async (tokens: ReadonlyArray<string>) => {
    const answers = await Promise.all(tokens.map((token) => t.mutation(api.sessions.renew, { sessionToken: token })));
    return Arr.getSomes(answers.map(Option.fromNullOr)).length;
  };
  const listed = async () => (await t.query(api.linkedDevices.list, { sessionToken })).devices;
  return { t, ...ids, admin, sessionToken, addDevices, addSessions, accepted, listed };
}

describe("signing out a device", () => {
  test(
    "ends every live session it has, however many",
    async () => {
      const { t, sessionToken, addDevices, addSessions, accepted, listed } = await setUp();
      const deviceId = lastOf(await addDevices(1, () => ({ secretHash: "busy" })));
      const tokens = await addSessions(600, { deviceId });
      expect(await t.mutation(api.linkedDevices.signOut, { sessionToken, deviceId })).toEqual({ sessionsEnded: 600 });
      expect(await accepted(tokens)).toBe(0);
      expect(await listed()).toContainEqual(expect.objectContaining({ deviceId, signedIn: false }));
      expect(await accepted([sessionToken])).toBe(1);
    },
    TIMEOUT,
  );

  test(
    "by itself ends its other sessions too",
    async () => {
      const { t, addDevices, addSessions, accepted } = await setUp();
      const deviceId = lastOf(await addDevices(1, () => ({ secretHash: "busy" })));
      const tokens = await addSessions(600, { deviceId });
      await t.mutation(api.sessions.signOut, { sessionToken: lastOf(tokens) });
      expect(await accepted(tokens)).toBe(0);
    },
    TIMEOUT,
  );

  test(
    "ends its live session behind any number already revoked, which the list shows until then",
    async () => {
      const { t, sessionToken, addDevices, addSessions, accepted, listed } = await setUp();
      const deviceId = lastOf(await addDevices(1, () => ({ secretHash: "busy" })));
      await addSessions(600, { deviceId, revokedAt: 1 });
      const live = await addSessions(1, { deviceId, expiresAt: LATER + 10_000 });
      expect(await listed()).toContainEqual(expect.objectContaining({ deviceId, signedIn: true }));
      expect(await t.mutation(api.linkedDevices.signOut, { sessionToken, deviceId })).toEqual({ sessionsEnded: 1 });
      expect(await accepted(live)).toBe(0);
      expect(await listed()).toContainEqual(expect.objectContaining({ deviceId, signedIn: false }));
    },
    TIMEOUT,
  );

  test(
    "fails when one transaction can't end them all, and never says it is done",
    async () => {
      // The in-memory runtime doesn't count the read each write takes, which is what limits Convex, so its writes are limited here.
      const { t, sessionToken, addDevices, addSessions, accepted, listed } = await setUp(400);
      const deviceId = lastOf(await addDevices(1, () => ({ secretHash: "busy" })));
      const tokens = [...(await addSessions(300, { deviceId })), ...(await addSessions(300, { deviceId }))];
      await expect(t.mutation(api.linkedDevices.signOut, { sessionToken, deviceId })).rejects.toThrow("Wrote too many documents");
      expect(await accepted(tokens)).toBe(600);
      expect(await listed()).toContainEqual(expect.objectContaining({ deviceId, signedIn: true }));
    },
    TIMEOUT,
  );
});

describe("removing a passkey", () => {
  test(
    "ends every session it opened, or a passkey removed before it, and no other",
    async () => {
      const { t, accountId, kept, removed, sessionToken, addDevices, addSessions, accepted } = await setUp();
      const deviceId = lastOf(await addDevices(1, () => ({ secretHash: "busy" })));
      const earlier = await t.run(async ({ db }) => {
        const passkeyId = await db.insert("passkeys", { accountId, credentialId: "earlier", publicKey: "key", createdAt: 1 });
        await db.delete(passkeyId);
        return passkeyId;
      });
      await addSessions(600, { deviceId, passkeyId: removed, revokedAt: 1 });
      const staying = await addSessions(600, { deviceId, passkeyId: kept });
      const ending = [
        ...(await addSessions(600, { deviceId, passkeyId: removed, expiresAt: LATER + 10_000 })),
        ...(await addSessions(1, { deviceId, passkeyId: earlier, expiresAt: LATER + 10_000 })),
      ];
      expect((await t.query(internal.keychain.removalOf, { sessionToken, passkeyId: removed })).endsSessions).toEqual([{ deviceId, thisDevice: false }]);
      expect(await t.mutation(internal.keychain.detachPasskey, { sessionToken, passkeyId: removed, authorizedBy: kept })).toEqual({ sessionsEnded: 601 });
      expect(await accepted(ending)).toBe(0);
      expect(await accepted([...staying, sessionToken])).toBe(601);
    },
    TIMEOUT,
  );

  test(
    "keeps the sessions of a passkey added after hundreds of others, which the account's lists show",
    async () => {
      const { t, accountId, kept, removed, sessionToken, addDevices, addSessions, accepted } = await setUp();
      const newest = await t.run(async ({ db }) => {
        for (const place of Arr.makeBy(300, (index) => index))
          await db.insert("passkeys", { accountId, credentialId: `passkey-${place}`, publicKey: "key", createdAt: 2 });
        return await db.insert("passkeys", { accountId, credentialId: "newest", publicKey: "key", createdAt: 3 });
      });
      expect(lastOf((await t.query(api.keychain.list, { sessionToken })).passkeys).passkeyId).toBe(newest);
      expect((await present(t.query(api.accounts.me, { sessionToken }))).passkeys).toHaveLength(303);
      expect((await present(t.mutation(internal.auth.accountOfSession, { sessionToken }))).credentialIds).toContain("newest");
      const deviceId = lastOf(await addDevices(1, () => ({ secretHash: "phone" })));
      const staying = await addSessions(1, { deviceId, passkeyId: newest });
      expect(await t.mutation(internal.keychain.detachPasskey, { sessionToken, passkeyId: removed, authorizedBy: kept })).toEqual({ sessionsEnded: 0 });
      expect(await accepted(staying)).toBe(1);
    },
    TIMEOUT,
  );

  test(
    "takes the role from a signed-out session admin it last signed in, however many devices came before",
    async () => {
      const { t, kept, removed, sessionToken, addDevices, addSessions } = await setUp();
      await addDevices(300, (place) => ({ secretHash: `browser-${place}` }));
      const [late, others] = [
        lastOf(await addDevices(1, () => ({ secretHash: "late", sessionAdmin: true }))),
        lastOf(await addDevices(1, () => ({ secretHash: "others", sessionAdmin: true }))),
      ];
      await addSessions(1, { deviceId: late, passkeyId: removed, expiresAt: 1 });
      await addSessions(1, { deviceId: others, passkeyId: kept, expiresAt: 1 });
      await t.mutation(internal.keychain.detachPasskey, { sessionToken, passkeyId: removed, authorizedBy: kept });
      const roles = await t.run(async ({ db }) => ({ late: await present(db.get(late)), others: await present(db.get(others)) }));
      expect({ late: isSessionAdmin(roles.late), others: isSessionAdmin(roles.others) }).toEqual({ late: false, others: true });
    },
    TIMEOUT,
  );

  test(
    "is refused, and ends nothing, for an account with more live sessions than are read at once",
    async () => {
      const { t, kept, removed, sessionToken, addDevices, addSessions, accepted } = await setUp();
      const deviceId = lastOf(await addDevices(1, () => ({ secretHash: "busy" })));
      const tokens = await addSessions(MOST_DOCUMENTS, { deviceId, passkeyId: removed });
      const refused = `There are more than ${MOST_DOCUMENTS} live sessions on this account, too many to read at once, so nothing was done.`;
      expect(await refusal(t.mutation(internal.keychain.detachPasskey, { sessionToken, passkeyId: removed, authorizedBy: kept }))).toBe(refused);
      expect(await refusal(t.query(api.linkedDevices.list, { sessionToken }))).toBe(refused);
      expect(await accepted([sessionToken, lastOf(tokens)])).toBe(2);
    },
    TIMEOUT,
  );
});

describe("the device list", () => {
  test(
    "shows a signed-in device after hundreds of sign-ins that never checked in, which it leaves out",
    async () => {
      const { t, admin, sessionToken, addDevices, addSessions, accepted, listed } = await setUp();
      await addDevices(300, () => ({}));
      const newest = lastOf(await addDevices(1, () => ({})));
      const tokens = await addSessions(1, { deviceId: newest });
      expect((await listed()).map(({ deviceId }) => deviceId)).toEqual([admin, newest]);
      expect(await t.mutation(api.linkedDevices.signOut, { sessionToken, deviceId: newest })).toEqual({ sessionsEnded: 1 });
      expect(await accepted(tokens)).toBe(0);
      expect((await listed()).map(({ deviceId }) => deviceId)).toEqual([admin]);
    },
    TIMEOUT,
  );

  test(
    "shows every browser, computer and session admin, signed in or not, and each once",
    async () => {
      const { t, admin, sessionToken, addDevices, addSessions, listed } = await setUp();
      const browsers = await addDevices(300, (place) => ({ secretHash: `browser-${place}` }));
      const computers = await addDevices(300, (place) => ({ kind: "computer", publicKey: btoa(`key-${place}`) }));
      const legacyAdmin = await addDevices(1, () => ({ kind: "phone", sessionAdmin: true }));
      await addSessions(1, { deviceId: lastOf(computers) });
      const devices = await listed();
      expect(devices.map(({ deviceId }) => deviceId).toSorted()).toEqual([admin, ...browsers, ...computers, ...legacyAdmin].toSorted());
      expect(devices.filter(({ signedIn }) => signedIn).map(({ deviceId }) => deviceId)).toEqual([admin, lastOf(computers)]);
      expect((await t.query(api.machines.list, { sessionToken })).map(({ machineId }) => machineId).toSorted()).toEqual(computers.toSorted());
    },
    TIMEOUT,
  );
});

test(
  "forgetting a device leaves none of its requests, and joining one leaves none of its approval registrations",
  async () => {
    const { t, accountId, addDevices } = await setUp();
    const machine = { publicKey: "computer", osName: "Mac", keyStorage: "file" };
    const request = { claimSecretHash: "claim", expiresAt: LATER };
    const deviceId = lastOf(await addDevices(1, () => ({ kind: "computer", publicKey: "computer" })));
    const [from, into] = [lastOf(await addDevices(1, () => ({}))), lastOf(await addDevices(1, () => ({ secretHash: "phone" })))];
    await t.run(async ({ db }) => {
      for (const place of Arr.makeBy(600, (index) => index)) {
        await db.insert("signInRequests", { ...request, previousDeviceId: deviceId });
        await db.insert("signInRequests", { ...request, forAccountId: accountId, machine });
        await db.insert("signInRequests", { ...request, approvedAccountId: accountId, machine });
        await db.insert("approvalDevices", { accountId, deviceId: from, expoPushToken: `token-${place}`, label: "Phone", createdAt: 1 });
      }
      await forgetDevice(db, await present(db.get(deviceId)));
      await joinDevices(db, { from: await present(db.get(from)), into: await present(db.get(into)) });
    });
    const left = await t.run(async ({ db }) => ({
      requests: await db.query("signInRequests").withIndex("by_creation_time").take(1),
      registrations: await db
        .query("approvalDevices")
        .withIndex("by_device", (q) => q.eq("deviceId", from))
        .take(1),
    }));
    expect(left).toEqual({ requests: [], registrations: [] });
  },
  TIMEOUT,
);

test(
  "a sign-in request goes to the session admin whose phone registered after hundreds of others",
  async () => {
    const { t, accountId, admin, addDevices } = await setUp();
    const other = lastOf(await addDevices(1, () => ({ kind: "phone", secretHash: "other" })));
    await t.run(async ({ db }) => {
      const registration = { accountId, label: "Phone", createdAt: 1 };
      for (const place of Arr.makeBy(300, (index) => index))
        await db.insert("approvalDevices", { ...registration, deviceId: other, expoPushToken: `token-${place}` });
      await db.insert("approvalDevices", { ...registration, deviceId: admin, expoPushToken: "admin" });
    });
    expect((await t.run(({ db }) => approvalRegistrations(db, accountId))).map(({ expoPushToken }) => expoPushToken)).toEqual(["admin"]);
  },
  TIMEOUT,
);

test(
  "a deploy gives a device to a live session without one, however many sessions expire before it",
  async () => {
    const { t, admin, addSessions } = await setUp();
    await addSessions(1100, { deviceId: admin });
    await addSessions(300, { revokedAt: 1 });
    const tokens = await addSessions(300, { expiresAt: LATER + 10_000 });
    expect(await t.mutation(internal.linkedDevices.backfill, {})).toEqual({ sessions: 300, machines: 0, approvalDevices: 0 });
    const session = await t.run(async ({ db }) => {
      const tokenHash = await sha256Hex(lastOf(tokens));
      return await present(
        db
          .query("sessions")
          .withIndex("by_token_hash", (q) => q.eq("tokenHash", tokenHash))
          .unique(),
      );
    });
    expect(session).toHaveProperty("deviceId");
    // The account had two passkeys when it opened, so which one opened it isn't known.
    expect(session).not.toHaveProperty("passkeyId");
  },
  TIMEOUT,
);

describe("an organization", () => {
  /** An organization with 600 members, and the one user the index has last, whose session is `last`. */
  async function crowded() {
    const { t } = await setUp();
    const { organizationId, members } = await t.run(async ({ db }) => {
      const organizationId = await db.insert("organizations", { name: "acme", seeded: true, membershipsInitialized: true });
      const members: Array<{ readonly accountId: Id<"accounts">; readonly username: string }> = [];
      for (const place of Arr.makeBy(600, (index) => index)) {
        const username = `user-${place}`;
        const accountId = await db.insert("accounts", { username, webAuthnUserId: username, createdAt: 1 });
        await db.insert("organizationMemberships", { organizationId, accountId, role: "member" });
        members.push({ accountId, username });
      }
      return { organizationId, members: members.toSorted((a, b) => (a.accountId < b.accountId ? -1 : 1)) };
    });
    const owner = lastOf(members);
    const makeOwner = (accountId: Id<"accounts">) => t.mutation(internal.organizationMemberships.set, { organizationId, accountId, role: "owner" });
    await makeOwner(owner.accountId);
    const tokenHash = await sha256Hex("last");
    await t.run(({ db }) => db.insert("sessions", { accountId: owner.accountId, tokenHash, origin: "browser", createdAt: 1, expiresAt: LATER }));
    return { t, organizationId, members, owner, makeOwner };
  }

  test(
    "with hundreds of users keeps its only owner, and lets one of two go",
    async () => {
      const { t, members, owner, makeOwner } = await crowded();
      const named = { sessionToken: "last", name: "acme", username: owner.username };
      const keepsOne = "An organization keeps at least one owner.";
      expect(await refusal(t.mutation(api.organizationMemberships.remove, named))).toBe(keepsOne);
      expect(await refusal(t.mutation(api.organizationMemberships.setRole, { ...named, role: "member" }))).toBe(keepsOne);
      await makeOwner(lastOf(members.slice(0, -1)).accountId);
      await t.mutation(api.organizationMemberships.remove, named);
      expect(await refusal(t.query(api.organizationMemberships.list, { sessionToken: "last", name: "acme" }))).toBe(
        "This organization is unavailable to this account.",
      );
    },
    TIMEOUT,
  );

  test(
    "with hundreds of users lists every one of them, and which is the caller",
    async () => {
      const { t, members, owner } = await crowded();
      const listed = await t.query(api.organizationMemberships.list, { sessionToken: "last", name: "acme" });
      expect(listed.role).toBe("owner");
      expect(listed.users.map(({ username }) => username).toSorted()).toEqual(members.map(({ username }) => username).toSorted());
      expect(listed.users.filter(({ you }) => you).map(({ username }) => username)).toEqual([owner.username]);
      expect(firstOf(listed.users)).toMatchObject({ username: owner.username, role: "owner" });
    },
    TIMEOUT,
  );

  test(
    "with hundreds of repositories finds the last one for its owner and for its server",
    async () => {
      const { t, organizationId, owner } = await crowded();
      await t.run(async ({ db }) => {
        for (const place of Arr.makeBy(600, (index) => index)) {
          const id = `${place}`;
          await db.insert("codeRepositories", { organizationId, repositoryId: id, repositoryOwnerId: id, owner: `owner-${place}`, name: "app" });
        }
        await db.patch(organizationId, { convexServer: { hosting: "selfHosted", url: "https://server.example" } });
      });
      expect(await t.run(({ db }) => ownedRepositoryNamed(db, { accountId: owner.accountId, owner: "owner-599", name: "app" }))).toMatchObject({
        status: "found",
        repository: { repositoryId: "599" },
      });
      const { uses } = await t.run(({ db }) => githubUsesOfAccount(db, owner.accountId));
      expect(uses.flatMap(({ reach }) => reach)).toContain("owner-599");
      await t.mutation(internal.organizations.bindConvexServerToRegistered, { organizationId, githubRepositoryId: "599" });
      const bound = await t.run(async ({ db }) => {
        const organization = await present(db.get(organizationId));
        const maybeRepositoryId = Option.flatMapNullishOr(Option.fromUndefinedOr(organization.convexServer), (server) => server.codeRepositoryId);
        return await present(db.get(Option.getOrThrow(maybeRepositoryId)));
      });
      expect(bound.repositoryId).toBe("599");
    },
    TIMEOUT,
  );

  test(
    "with hundreds of repositories lists every one of them to its users",
    async () => {
      const { t, organizationId } = await crowded();
      await t.run(async ({ db }) => {
        for (const place of Arr.makeBy(600, (index) => index)) {
          const id = `${place}`;
          await db.insert("codeRepositories", { organizationId, repositoryId: id, repositoryOwnerId: id, owner: `owner-${place}`, name: "app" });
        }
      });
      const listed = await t.query(api.organizations.list, { sessionToken: "last" });
      expect(listed).toHaveLength(1);
      expect(firstOf(listed).codeRepositories).toHaveLength(600);
    },
    TIMEOUT,
  );

  test(
    "is among its member's organizations, however many joined before it",
    async () => {
      const { t, accountId } = await setUp();
      await t.run(async ({ db }) => {
        for (const place of Arr.makeBy(300, (index) => index)) {
          const organizationId = await db.insert("organizations", { name: `organization-${place}` });
          await db.insert("organizationMemberships", { organizationId, accountId, role: "owner" });
        }
      });
      const names = (await t.run(({ db }) => organizationsForMember(db, accountId, true))).map(({ name }) => name);
      expect(names).toHaveLength(300);
      expect(names).toContain("organization-299");
    },
    TIMEOUT,
  );
});

test(
  "the account's passkey providers include the live one that expires last, behind hundreds of revoked and unready sessions, and never a revoked one",
  async () => {
    const { t, sessionToken, addDevices, addSessions } = await setUp();
    await addSessions(300, { revokedAt: 1 });
    await addSessions(300, {});
    await addSessions(1, { passkeyProviderEnabled: true, revokedAt: 1, expiresAt: LATER + 20_000 });
    const deviceId = lastOf(await addDevices(1, () => ({ kind: "phone", secretHash: "ready" })));
    await addSessions(1, { deviceId, passkeyProviderEnabled: true, passkeyProviderUpdatedAt: 1, expiresAt: LATER + 10_000 });
    expect(await t.query(api.sessions.passkeyProviders, { sessionToken })).toEqual([
      expect.objectContaining({ deviceId, kind: "phone", thisSession: false, thisDevice: false, passkeyProviderEnabled: true }),
    ]);
  },
  TIMEOUT,
);

test(
  "an account's phone diagnostics include a phone added after hundreds of other devices",
  async () => {
    const { t, addDevices } = await setUp();
    await addDevices(300, (place) => ({ secretHash: `browser-${place}`, lastCheckInAt: 1 }));
    // Sign-ins that never checked in hold no secret, and are not read.
    await addDevices(300, () => ({ kind: "phone" }));
    const now = Date.now();
    await addDevices(1, () => ({ kind: "phone", secretHash: "phone", lastCheckInAt: now }));
    expect(await t.query(internal.appCrashReports.forPhoneCheckIns, { username: "owner" })).toEqual([{ lastCheckInAt: now, reports: [] }]);
  },
  TIMEOUT,
);

test(
  "the phone check-ins count every phone that checked in, and each version, past thousands",
  async () => {
    const { t, addDevices } = await setUp();
    const older = { release: "0.1.0" };
    const newer = { release: "0.2.0", app: { runtime: "0.5.0" } };
    await addDevices(2100, (place) => ({ kind: "phone", secretHash: `phone-${place}`, lastCheckInAt: place + 1, running: place % 2 === 0 ? older : newer }));
    await addDevices(1, () => ({ kind: "phone" }));
    expect(await t.action(internal.linkedDevices.phoneCheckIns, {})).toEqual({
      phones: 2100,
      lastAt: 2100,
      running: [
        { running: newer, phones: 1050, lastAt: 2100 },
        { running: older, phones: 1050, lastAt: 2099 },
      ],
    });
  },
  TIMEOUT,
);

test(
  "the deploy makes the recorded owner of every organization a member, past thousands",
  async () => {
    const { t, accountId } = await setUp();
    await t.run(async ({ db }) => {
      for (const place of Arr.makeBy(4100, (index) => index)) await db.insert("organizations", { name: `organization-${place}`, ownerAccountId: accountId });
    });
    await t.action(internal.organizations.initializeMemberships, {});
    const memberships = await t.run(({ db }) =>
      db
        .query("organizationMemberships")
        .withIndex("by_account", (q) => q.eq("accountId", accountId))
        .take(5000),
    );
    expect(new Set(memberships.map(({ organizationId }) => organizationId)).size).toBe(4100);
    expect(memberships.every(({ role }) => role === "owner")).toBe(true);
  },
  TIMEOUT,
);

test(
  "the deploy's membership counts read every organization, past thousands",
  async () => {
    const { t, accountId } = await setUp();
    const withoutOwner = new Set([4096, 4097, 4098]);
    await t.run(async ({ db }) => {
      for (const place of Arr.makeBy(4100, (index) => index)) {
        const organizationId = await db.insert("organizations", { name: place === 4099 ? "jive-sh" : `organization-${place}` });
        if (!withoutOwner.has(place)) await db.insert("organizationMemberships", { organizationId, accountId, role: "owner" });
      }
    });
    expect(await t.action(internal.organizations.membershipCounts, {})).toEqual({ organizations: 4100, withoutOwner: 3, registeredWithOwner: 1 });
  },
  TIMEOUT,
);
