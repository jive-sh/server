import { expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { ConvexError } from "convex/values";
import type { WithoutSystemFields } from "convex/server";
import type { Doc } from "../convex/_generated/dataModel";
import { internal } from "../convex/_generated/api";
import { MANAGED_REFUSALS } from "../convex/model/billing";
import { UNUSABLE_SIGN_IN_REQUEST } from "../convex/model/signInRequests";
import { sha256Hex } from "../convex/model/tokens";
import schema from "../convex/schema";

/** Approving a program's request by its link, and finishing a managed organization's creation: who may, and once. */

const LINK = "link-secret";

async function setUp() {
  const t = convexTest(schema, {
    "../convex/_generated/api.js": () => import("../convex/_generated/api.js"),
    "../convex/auth.ts": () => import("../convex/auth"),
    "../convex/organizations.ts": () => import("../convex/organizations"),
  });
  const now = Date.now();
  const approvalLinkHash = await sha256Hex(LINK);
  const ids = await t.run(async ({ db }) => {
    const accountId = await db.insert("accounts", { username: "owner", webAuthnUserId: "owner", createdAt: 1 });
    return {
      accountId,
      otherId: await db.insert("accounts", { username: "other", webAuthnUserId: "other", createdAt: 1 }),
      passkeyId: await db.insert("passkeys", { accountId, credentialId: "credential", publicKey: "key", createdAt: 1 }),
    };
  });
  /** Opens a request like one a program made, and answers how its link approves it. */
  const requestLike = async (fields: Partial<WithoutSystemFields<Doc<"signInRequests">>>) => {
    const requestId = await t.run(({ db }) => db.insert("signInRequests", { claimSecretHash: "claim", expiresAt: now + 60_000, approvalLinkHash, ...fields }));
    const approve = () => t.mutation(internal.auth.openSession, {
      accountId: ids.accountId, passkeyId: ids.passkeyId, tokenHash: crypto.randomUUID(), signInRequestId: requestId, approvalLinkSecret: LINK,
    });
    const stored = async () => (await t.run(({ db }) => db.query("signInRequests").collect())).filter(({ _id }) => _id === requestId);
    return { approve, stored };
  };
  return { t, now, requestLike, ...ids };
}

async function refusal(call: Promise<unknown>): Promise<unknown> {
  const answer = await call.catch((cause: unknown) => cause);
  if (!(answer instanceof ConvexError)) throw new Error("the call wasn't refused");
  return answer.data;
}

test("a link approves neither a request that ended, was claimed or refused, nor one somebody approved", async () => {
  const { requestLike, now, otherId } = await setUp();
  const unusable = [{ expiresAt: now - 1 }, { claimedAt: 1 }, { refusedAt: 1 }, { approvedAccountId: otherId, approvedAt: 1 }];
  for (const fields of unusable) {
    const { approve, stored } = await requestLike(fields);
    expect(await refusal(approve())).toBe(UNUSABLE_SIGN_IN_REQUEST);
    expect(await stored()).toEqual([expect.objectContaining(fields)]);
  }
});

test("approving by the link uses it up", async () => {
  const { requestLike, accountId } = await setUp();
  const { approve, stored } = await requestLike({});
  await approve();
  const rows = await stored();
  expect(rows).toEqual([expect.objectContaining({ approvedAccountId: accountId })]);
  expect(rows.filter((row) => "approvalLinkHash" in row)).toEqual([]);
});

test("an approval from a place that couldn't be found clears the computer's old one", async () => {
  const { t, requestLike, accountId } = await setUp();
  await t.run(({ db }) => db.insert("linkedDevices", {
    accountId, kind: "computer", publicKey: "machine", trusted: true, firstSeenAt: 1, lastIpAddress: "203.0.113.7", lastLocation: { city: "Toronto", latitude: 43.7, longitude: -79.4 },
  }));
  const { approve } = await requestLike({ machine: { publicKey: "machine", osName: "Mac", keyStorage: "file" } });
  await approve();
  const computers = (await t.run(({ db }) => db.query("linkedDevices").collect())).filter(({ kind }) => kind === "computer");
  expect(computers).toEqual([expect.objectContaining({ osName: "Mac", trusted: true })]);
  expect(computers.filter((row) => "lastLocation" in row || "lastIpAddress" in row)).toEqual([]);
});

test("only the account whose project was claimed finishes a managed creation without billing details", async () => {
  const { t, now, accountId, otherId } = await setUp();
  await t.run(async ({ db }) => {
    await db.insert("sessions", { accountId, tokenHash: await sha256Hex("owner-session"), origin: "browser", createdAt: now, expiresAt: now + 60_000 });
    await db.insert("platformSettings", { managedOrganizationsNeedBilling: true });
    await db.insert("organizationCreations", { name: "mine", accountId, projectRequested: true, deploymentRequested: false });
    await db.insert("organizationCreations", { name: "unclaimed", accountId, projectRequested: false, deploymentRequested: false });
    await db.insert("organizationCreations", { name: "others", accountId: otherId, projectRequested: true, deploymentRequested: false });
  });
  const refusalFor = (name: string) => t.query(internal.organizations.creator, { sessionToken: "owner-session", name });
  expect(await refusalFor("mine")).toEqual({ status: "signedIn", accountId, managedRefusal: null });
  for (const name of ["unclaimed", "others", "new"]) {
    expect(await refusalFor(name)).toEqual({ status: "signedIn", accountId, managedRefusal: MANAGED_REFUSALS.needsBilling });
  }
});
