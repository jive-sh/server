import { expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { ConvexError } from "convex/values";
import { api } from "../convex/_generated/api";
import { NOT_SIGNED_IN, SESSION_MS } from "../convex/model/sessions";
import { sha256Hex } from "../convex/model/tokens";
import schema from "../convex/schema";
import { Option, Schema, Struct } from "effect";
import { present } from "./support/calls";

/** An identity as the account's page sends and gets it: null where there is none. */
const identityOf = Schema.encodeSync(Schema.Struct({ gitUsername: Schema.OptionFromNullOr(Schema.String), gitEmail: Schema.OptionFromNullOr(Schema.String) }));
const emptyIdentity = identityOf({ gitUsername: Option.none(), gitEmail: Option.none() });
const owner = { sessionToken: "owner-session" };
const other = { sessionToken: "other-session" };
const modules = {
  "../convex/_generated/api.js": () => import("../convex/_generated/api.js"),
  "../convex/accounts.ts": () => import("../convex/accounts"),
  "../convex/organizationMemberships.ts": () => import("../convex/organizationMemberships"),
  "../convex/signInRequests.ts": () => import("../convex/signInRequests"),
};

async function fixture() {
  const t = convexTest(schema, modules);
  const priorExpiry = Date.now() + 60_000;
  const { ownerSession, requestId } = await t.run(async ({ db }) => {
    const organizationId = await db.insert("organizations", { name: "acme", seeded: true, membershipsInitialized: true });
    const ownerId = await db.insert("accounts", { username: "owner", chosenUsername: "jive-owner", webAuthnUserId: "owner", createdAt: Date.now() });
    const otherId = await db.insert("accounts", { username: "other", webAuthnUserId: "other", createdAt: Date.now() });
    const insertSession = async (
      accountId: typeof ownerId,
      token: string,
      expiresAt: number,
      revoked: { readonly revokedAt: number } | Record<string, never> = {},
    ) => db.insert("sessions", { accountId, tokenHash: await sha256Hex(token), origin: "browser", createdAt: Date.now(), expiresAt, ...revoked });
    const ownerSession = await insertSession(ownerId, owner.sessionToken, priorExpiry);
    await insertSession(otherId, other.sessionToken, priorExpiry);
    await insertSession(ownerId, "expired", 0);
    await insertSession(ownerId, "revoked", priorExpiry, { revokedAt: Date.now() });
    await db.insert("organizationMemberships", { organizationId, accountId: ownerId, role: "owner" });
    await db.insert("organizationMemberships", { organizationId, accountId: otherId, role: "member" });
    const requestId = await db.insert("signInRequests", {
      forAccountId: ownerId,
      claimSecretHash: "claim-hash",
      expiresAt: priorExpiry,
      previousSignInAt: 123,
    });
    return { ownerSession, requestId };
  });
  return { t, requestId, priorExpiry, ownerExpiry: () => t.run(async ({ db }) => (await present(db.get(ownerSession))).expiresAt) };
}

async function failure(call: Promise<unknown>) {
  try {
    await call;
  } catch (error) {
    if (error instanceof ConvexError) return error.data;
    throw error;
  }
  throw new Error("Expected the call to fail");
}

test("Git identity is only the caller's, and is absent from account, organization and sign-in summaries", async () => {
  const { t, requestId, priorExpiry, ownerExpiry } = await fixture();
  const ownerIdentity = { gitUsername: "Zoë Git", gitEmail: "zoe+commits@example.com" };
  const otherIdentity = { gitUsername: "Other Git", gitEmail: "other@example.org" };
  const orgList = () => t.query(api.organizationMemberships.list, { ...other, name: "acme" });
  const describe = () => t.query(api.signInRequests.describe, { requestId });
  const beforeOrg = await orgList();
  const beforeRequest = await present(describe());
  expect(beforeRequest.status).toBe("pending");
  expect(await t.query(api.accounts.gitIdentity, owner)).toEqual(emptyIdentity);
  expect(await present(ownerExpiry())).toBe(priorExpiry);
  expect(await t.mutation(api.accounts.setGitIdentity, { ...owner, gitUsername: "  Zoë Git  ", gitEmail: "  zoe+commits@example.com  " })).toEqual(
    ownerIdentity,
  );
  const extended = await present(ownerExpiry());
  expect(extended).toBeGreaterThanOrEqual(priorExpiry - 60_000 + SESSION_MS);
  expect(await t.query(api.accounts.gitIdentity, other)).toEqual(emptyIdentity);
  expect(await t.mutation(api.accounts.setGitIdentity, { ...other, ...otherIdentity })).toEqual(otherIdentity);
  expect(await t.query(api.accounts.gitIdentity, owner)).toEqual(ownerIdentity);
  expect(await present(ownerExpiry())).toBe(extended);
  expect(await present(t.query(api.accounts.me, owner))).toEqual({
    username: "jive-owner",
    createdAt: expect.any(Number),
    sessionExpiresAt: extended,
    passkeys: [],
  });
  expect(await orgList()).toEqual(beforeOrg);
  expect(await present(describe())).toEqual(beforeRequest);
});

test("fields clear independently and concurrent updates to different fields keep both", async () => {
  const { t } = await fixture();
  await Promise.all([
    t.mutation(api.accounts.setGitIdentity, { ...owner, gitUsername: "A Git name" }),
    t.mutation(api.accounts.setGitIdentity, { ...owner, gitEmail: "a@example.com" }),
  ]);
  expect(await t.query(api.accounts.gitIdentity, owner)).toEqual({ gitUsername: "A Git name", gitEmail: "a@example.com" });
  expect(await t.mutation(api.accounts.setGitIdentity, { ...owner, gitUsername: "   " })).toEqual(
    identityOf({ gitUsername: Option.none(), gitEmail: Option.some("a@example.com") }),
  );
  expect(await t.mutation(api.accounts.setGitIdentity, { ...owner, ...Struct.pick(emptyIdentity, ["gitEmail"]) })).toEqual(emptyIdentity);
  expect(await t.query(api.accounts.gitIdentity, owner)).toEqual(emptyIdentity);
});

test("invalid identity values leave the account and session unchanged", async () => {
  const { t, priorExpiry, ownerExpiry } = await fixture();
  for (const gitUsername of ["before\n", "\rname", "a\tb", "a\u0085b", "a\u2028b", "<name>", "a".repeat(129)]) {
    expect(await failure(t.mutation(api.accounts.setGitIdentity, { ...owner, gitUsername, gitEmail: "a@example.com" }))).toMatch(/^Git username/);
  }
  for (const gitEmail of [
    "\u0000a@example.com",
    "a@example.com\n",
    "a <a@example.com>",
    "a b@example.com",
    "a@b",
    "a@@example.com",
    "a..b@example.com",
    "a@-example.com",
    "a@" + "b".repeat(252) + ".com",
  ]) {
    expect(await failure(t.mutation(api.accounts.setGitIdentity, { ...owner, gitUsername: "A Git name", gitEmail }))).toMatch(/Git email/);
  }
  expect(await t.query(api.accounts.gitIdentity, owner)).toEqual(emptyIdentity);
  expect(await present(ownerExpiry())).toBe(priorExpiry);
});

test("unknown, expired and revoked sessions are refused before identity validation", async () => {
  const { t } = await fixture();
  for (const sessionToken of ["unknown", "expired", "revoked"]) {
    expect(await failure(t.query(api.accounts.gitIdentity, { sessionToken }))).toBe(NOT_SIGNED_IN);
    expect(await failure(t.mutation(api.accounts.setGitIdentity, { sessionToken, gitEmail: "invalid" }))).toBe(NOT_SIGNED_IN);
  }
});
