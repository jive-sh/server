import { expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { ConvexError } from "convex/values";
import { APPEARANCE_CHOICES, LOOK_NAMES, TAB_STYLES } from "../client-exports";
import { api } from "../convex/_generated/api";
import { NOT_SIGNED_IN } from "../convex/model/sessions";
import { sha256Hex } from "../convex/model/tokens";
import schema from "../convex/schema";

const owner = { sessionToken: "owner" };
const sameAccount = { sessionToken: "owner-second-session" };
const other = { sessionToken: "other" };
const modules = {
  "../convex/_generated/api.js": () => import("../convex/_generated/api.js"),
  "../convex/accounts.ts": () => import("../convex/accounts"),
};

async function fixture() {
  const t = convexTest(schema, modules);
  const expiresAt = Date.now() + 60_000;
  const { ownerSession, ownerId } = await t.run(async ({ db }) => {
    const ownerId = await db.insert("accounts", { username: "owner", webAuthnUserId: "owner", createdAt: Date.now() });
    const otherId = await db.insert("accounts", { username: "other", webAuthnUserId: "other", createdAt: Date.now() });
    const establish = async ({ sessionToken }: { sessionToken: string }, accountId = ownerId, until = expiresAt) =>
      db.insert("sessions", { accountId, tokenHash: await sha256Hex(sessionToken), origin: "browser", createdAt: Date.now(), expiresAt: until });
    const ownerSession = await establish(owner);
    await establish(sameAccount);
    await establish(other, otherId);
    await establish({ sessionToken: "expired" }, ownerId, 0);
    return { ownerSession, ownerId };
  });
  return { t, ownerId, expiresAt, ownerExpiry: () => t.run(async ({ db }) => (await db.get(ownerSession))?.expiresAt) };
}

test("each exported choice is accepted, and partial writes keep the account's other choices", async () => {
  const { t, expiresAt, ownerExpiry } = await fixture();
  expect(await t.query(api.accounts.preferences, owner)).toEqual({});
  expect(await ownerExpiry()).toBe(expiresAt);

  for (const appearance of APPEARANCE_CHOICES) {
    expect(await t.mutation(api.accounts.setPreferences, { ...owner, appearance })).toEqual({ appearance });
    expect(await t.query(api.accounts.preferences, sameAccount)).toEqual({ appearance });
  }
  for (const theme of LOOK_NAMES) {
    expect(await t.mutation(api.accounts.setPreferences, { ...owner, theme })).toEqual({ appearance: "dark", theme });
    expect(await t.query(api.accounts.preferences, sameAccount)).toEqual({ appearance: "dark", theme });
  }
  for (const tabStyle of TAB_STYLES) {
    expect(await t.mutation(api.accounts.setPreferences, { ...owner, tabStyle })).toEqual({ appearance: "dark", theme: "bold", tabStyle });
    expect(await t.query(api.accounts.preferences, sameAccount)).toEqual({ appearance: "dark", theme: "bold", tabStyle });
  }
  expect(await ownerExpiry()).toBeGreaterThan(expiresAt);
});

test("preferences are isolated by account and never accept a caller-selected account", async () => {
  const { t, ownerId } = await fixture();
  const chosen = { appearance: "dark", theme: "ink", tabStyle: "boxed" } as const;
  await t.mutation(api.accounts.setPreferences, { ...owner, ...chosen });
  expect(await t.query(api.accounts.preferences, other)).toEqual({});
  await expect(t.query(api.accounts.preferences, { ...other, accountId: ownerId } as typeof other)).rejects.toThrow();
  await expect(t.mutation(api.accounts.setPreferences, { ...other, accountId: ownerId, appearance: "light" } as typeof other)).rejects.toThrow();
  expect(await t.mutation(api.accounts.setPreferences, { ...other, theme: "slate" })).toEqual({ theme: "slate" });
  expect(await t.query(api.accounts.preferences, other)).toEqual({ theme: "slate" });
  expect(await t.query(api.accounts.preferences, owner)).toEqual(chosen);
});

test("invalid choices are refused and leave stored preferences unchanged", async () => {
  const { t } = await fixture();
  await t.mutation(api.accounts.setPreferences, { ...owner, appearance: "system" });
  for (const field of ["appearance", "theme", "tabStyle"]) {
    await expect(t.mutation(api.accounts.setPreferences, { ...owner, [field]: "outside-the-list" })).rejects.toThrow();
  }
  expect(await t.query(api.accounts.preferences, owner)).toEqual({ appearance: "system" });
});

test("unknown and expired sessions are refused by both calls", async () => {
  const { t } = await fixture();
  for (const sessionToken of ["not-signed-in", "expired"]) {
    for (const call of [
      () => t.query(api.accounts.preferences, { sessionToken }),
      () => t.mutation(api.accounts.setPreferences, { sessionToken, appearance: "light" }),
    ]) {
      const failure = await call().catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(ConvexError);
      expect((failure as ConvexError<string>).data).toBe(NOT_SIGNED_IN);
    }
  }
});
