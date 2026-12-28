import { expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { api, internal } from "../convex/_generated/api";
import type { Doc } from "../convex/_generated/dataModel";
import { expired, unavailable } from "../convex/model/connectorSignInContract";
import { NOT_SIGNED_IN } from "../convex/model/sessions";
import { sha256Hex } from "../convex/model/tokens";
import schema from "../convex/schema";
import { Option } from "effect";
import type { Row } from "./support/calls";

/** Who may connect a provider's account to an organization, and what becomes of each sign-in request. */

const LATER = Date.now() + 60_000;

async function setUp() {
  const t = convexTest(schema, {
    "../convex/_generated/api.js": () => import("../convex/_generated/api.js"),
    "../convex/connections.ts": () => import("../convex/connections"),
    "../convex/connectorSignIns.ts": () => import("../convex/connectorSignIns"),
  });
  const ids = await t.run(async ({ db }) => {
    const owner = await db.insert("accounts", { username: "owner", webAuthnUserId: "owner", createdAt: 1 });
    const other = await db.insert("accounts", { username: "other", webAuthnUserId: "other", createdAt: 1 });
    const organization = await db.insert("organizations", { name: "acme", githubOwner: { id: "1", login: "acme" } });
    const unbound = await db.insert("organizations", { name: "unbound" });
    await db.insert("organizationMemberships", { organizationId: organization, accountId: owner, role: "owner" });
    await db.insert("organizationMemberships", { organizationId: unbound, accountId: other, role: "owner" });
    return { owner, other, organization };
  });
  const sessionOf = async (accountId: typeof ids.owner, end: { readonly expiresAt: number } | { readonly revokedAt: number } | Record<string, never> = {}) => {
    const sessionToken = crypto.randomUUID();
    const tokenHash = await sha256Hex(sessionToken);
    const session = await t.run(({ db }) => db.insert("sessions", { accountId, tokenHash, origin: "browser", createdAt: 1, expiresAt: LATER, ...end }));
    return { sessionToken, session };
  };
  return { t, sessionOf, ...ids };
}

test("an npm account is connected only through an unexpired request, once, and with a token", async () => {
  const { t, organization } = await setUp();
  const requestWith = async (requestId: string, expiresAt: number) => {
    const requestHash = await sha256Hex(requestId);
    await t.run(({ db }) => db.insert("connectionRequests", { organizationId: organization, connector: "npm", requestHash, expiresAt }));
  };
  const complete = (requestId: string, token: string) => t.action(api.connections.completeNpmConnection, { requestId, token });
  await requestWith("ended", 1);
  await requestWith("open", LATER);
  for (const requestId of ["unknown", "ended"])
    await expect(complete(requestId, "npm-token")).rejects.toThrow(/^the connection request is unknown, already used or expired/);
  await expect(complete("open", " ")).rejects.toThrow("the npm token is empty");
  await expect(complete("open", "npm-token")).rejects.toThrow(/^the connection request is unknown, already used or expired/);
});

test("GitHub and Jira are connected only by a signed-in owner of an organization they can serve, and only with a one-time code", async () => {
  const { t, sessionOf, owner, other } = await setUp();
  const connect = (sessionToken: string) => t.action(api.connections.connect, { sessionToken, system: "github", blob: "a token" });
  expect(await connect("no session")).toEqual({ status: "refused", reason: NOT_SIGNED_IN });
  expect(await connect((await sessionOf(owner, { revokedAt: 1 })).sessionToken)).toEqual({ status: "refused", reason: NOT_SIGNED_IN });
  expect(await connect((await sessionOf(other)).sessionToken)).toMatchObject({
    status: "refused",
    reason: expect.stringContaining("No organization this account owns is bound"),
  });
  expect(await connect((await sessionOf(owner)).sessionToken)).toEqual({ status: "refused", reason: "Only a system's one-time code can be connected." });
  const connectJira = async (accountId: typeof owner, organizationName: string) =>
    t.action(api.connections.connectJira, { sessionToken: (await sessionOf(accountId)).sessionToken, organizationName, blob: "a token" });
  for (const answer of [await connectJira(other, "acme"), await connectJira(owner, "unknown")]) {
    expect(answer).toEqual({ status: "refused", reason: "This organization is unavailable for Jira sign-in." });
  }
  const start = (sessionToken: string) => t.action(api.connections.start, { sessionToken, organizationName: "acme", system: "npm", inputs: {} });
  expect(await start("no session")).toEqual({ status: "refused", reason: NOT_SIGNED_IN });
  expect(await start((await sessionOf(other)).sessionToken)).toEqual(unavailable);
});

/** A sign-in request at a provider as `storeOAuth` takes it. */
const requestOf = (row: Pick<Doc<"connectorOAuthRequests">, "owner" | "session" | "organization">, requestId: string) => ({
  ...row,
  system: "convex",
  requestId,
  stateHash: `state of ${requestId}`,
  expiresAt: LATER,
  authorization: { sealed: "sealed", keyVersion: 1 },
  redirectUri: "https://jive.convex.site/connectors/oauth/callback",
  inputs: {},
  verifier: { sealed: "sealed", keyVersion: 1 },
});

test("a provider's sign-in is stored only for an owner who is still signed in, one at a time, and only its session sees it", async () => {
  const { t, sessionOf, owner, other, organization } = await setUp();
  const { session } = await sessionOf(owner);
  const store = (row: Parameters<typeof requestOf>[0], requestId: string) => t.mutation(internal.connectorSignIns.storeOAuth, requestOf(row, requestId));
  const ended = [await sessionOf(owner, { revokedAt: 1 }), await sessionOf(owner, { expiresAt: 1 }), await sessionOf(other)];
  for (const { session: endedSession } of ended) expect(await store({ owner, session: endedSession, organization }, "refused")).toEqual(unavailable);
  expect(await store({ owner: other, session: (await sessionOf(other)).session, organization }, "refused")).toEqual(unavailable);
  expect(await store({ owner, session, organization }, "first")).toMatchObject({ status: "waiting", requestId: "first" });
  expect(await store({ owner, session, organization }, "second")).toMatchObject({ status: "waiting", requestId: "first" });
  expect(await store({ owner, session: (await sessionOf(owner)).session, organization }, "third")).toEqual(unavailable);
});

test("a stored sign-in is read only by who started it, and says when it ended", async () => {
  const { t, sessionOf, owner, other, organization } = await setUp();
  const { session } = await sessionOf(owner);
  await t.mutation(internal.connectorSignIns.storeOAuth, requestOf({ owner, session, organization }, "request"));
  const asked = { owner, session, organization, system: "convex", requestId: "request" };
  expect(await t.query(internal.connectorSignIns.readOAuth, asked)).toMatchObject({ status: "waiting" });
  for (const another of [{ owner: other }, { session: (await sessionOf(owner)).session }, { system: "jira" }, { requestId: "another" }]) {
    expect(await t.query(internal.connectorSignIns.readOAuth, { ...asked, ...another })).toEqual(unavailable);
  }
  await t.run(async ({ db }) => {
    for (const { _id } of await db.query("connectorOAuthRequests").withIndex("by_creation_time").take(256)) await db.patch(_id, { expiresAt: 1 });
  });
  expect(await t.query(internal.connectorSignIns.readOAuth, asked)).toEqual(expired);
});

test("a provider's callback finishes only a request that waits and was claimed, and a declined one connects nothing", async () => {
  const { t, sessionOf, owner, organization } = await setUp();
  const { session } = await sessionOf(owner);
  const stateHash = await sha256Hex("state");
  const add = <Field extends keyof Row<"connectorOAuthRequests">>(requestId: string, fields: Pick<Row<"connectorOAuthRequests">, Field>) => {
    const { verifier, ...row } = requestOf({ owner, session, organization }, requestId);
    return t.run(({ db }) => db.insert("connectorOAuthRequests", { ...row, state: { status: "waiting", verifier }, ...fields }));
  };
  const stateOf = async (requestId: string) =>
    (await t.run(({ db }) => db.query("connectorOAuthRequests").withIndex("by_creation_time").take(256)))
      .filter((row) => row.requestId === requestId)
      .map(({ state }) => state);
  const ended = await add("ended", { expiresAt: 1 });
  expect(Option.fromNullishOr(await t.mutation(internal.connectorSignIns.claimOAuth, { stateHash: "state of ended" }))).toEqual(Option.none());
  const outcome = { status: "completed" as const, connectionId: "connection" };
  await t.mutation(internal.connectorSignIns.finishOAuth, { id: ended, requestId: "ended", outcome });
  expect(await stateOf("ended")).toMatchObject([{ status: "waiting" }]);
  const claimed = await add("claimed", { state: { status: "exchanging" } });
  await t.mutation(internal.connectorSignIns.finishOAuth, { id: claimed, requestId: "another", outcome });
  expect(await stateOf("claimed")).toEqual([{ status: "exchanging" }]);
  await t.mutation(internal.connectorSignIns.finishOAuth, { id: claimed, requestId: "claimed", outcome });
  expect(await stateOf("claimed")).toEqual([outcome]);
  await add("declined", { stateHash });
  expect(await t.action(internal.connectorSignIns.receiveOAuth, { state: "state" })).toBe(false);
  expect(await stateOf("declined")).toEqual([{ status: "refused", reason: "Authorization was declined." }]);
});
