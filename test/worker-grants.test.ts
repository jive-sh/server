import { expect, test } from "bun:test";
import { convexTest } from "convex-test";
import type { FunctionReference } from "convex/server";
import { v } from "convex/values";
import { api } from "../convex/_generated/api";
import schema from "../convex/schema";
import accountKeysSchema from "../convex/components/accountKeys/schema";
import { mutation } from "../convex/components/accountKeys/_generated/server";
import { workerRequestMessage } from "../convex/model/workerGrants";
import { sha256Hex, toBase64Url } from "../convex/model/tokens";
import { workerSigningFixture } from "./worker-signing-fixture";
import { componentFunction, present, rememberVariables, tokenParts } from "./support/calls";

const issue = api.organizations.workerToken;
const fixtureStore: FunctionReference<"mutation", "internal"> = componentFunction("accountKeys", "fixture", "seed");
const withdraw: FunctionReference<"mutation", "internal"> = componentFunction("accountKeys", "fixture", "withdraw");
const fixtureModule = {
  seed: mutation({
    args: { value: v.any() },
    handler: (ctx, { value }) => ctx.db.insert("workerSigningKeys", value),
  }),
  withdraw: mutation({
    args: { organizationId: v.string() },
    handler: async (ctx, { organizationId }) => {
      const key = await present(
        ctx.db
          .query("workerSigningKeys")
          .withIndex("by_organization", (q) => q.eq("organizationId", organizationId))
          .unique(),
      );
      await ctx.db.delete(key._id);
    },
  }),
};

test("worker grants require a live owner session, its linked machine signature, and a recorded managed deployment", async () => {
  const t = convexTest(schema, {
    "../convex/_generated/api.js": () => import("../convex/_generated/api.js"),
    "../convex/organizations.ts": () => import("../convex/organizations"),
    "../convex/http.ts": () => import("../convex/http"),
  });
  t.registerComponent("accountKeys", accountKeysSchema, {
    "../convex/components/accountKeys/_generated/server.ts": () => import("../convex/components/accountKeys/_generated/server"),
    "../convex/components/accountKeys/workerSigningKeys.ts": () => import("../convex/components/accountKeys/workerSigningKeys"),
    "../convex/components/accountKeys/accessTokenSigningKey.ts": () => import("../convex/components/accountKeys/accessTokenSigningKey"),
    "../convex/components/accountKeys/fixture.ts": async () => fixtureModule,
  });
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const publicKey = toBase64Url(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)));
  const tokenHash = await sha256Hex("owner-session");
  const now = Date.now();
  const setup = await t.run(async (ctx) => {
    const accountId = await ctx.db.insert("accounts", { username: "owner", webAuthnUserId: "owner", createdAt: now });
    const deviceId = await ctx.db.insert("linkedDevices", { accountId, kind: "computer", nickname: "fixture", publicKey, trusted: false, firstSeenAt: now });
    const session = await ctx.db.insert("sessions", { accountId, deviceId, tokenHash, origin: "signInRequest", createdAt: now, expiresAt: now + 180_000 });
    const organizationId = await ctx.db.insert("organizations", {
      name: "jive-sh",
      convexServer: { hosting: "managed", team: 1, url: "https://fixture.convex.cloud" },
    });
    const membership = await ctx.db.insert("organizationMemberships", { organizationId, accountId, role: "owner" });
    return { deviceId, session, organizationId, membership };
  });
  const signed = async (signedAt: number, purpose: "work" | "intake" = "work") => {
    const organization = "jive-sh" as const;
    const signature = await crypto.subtle.sign(
      { name: "ECDSA", hash: "SHA-256" },
      pair.privateKey,
      new TextEncoder().encode(workerRequestMessage({ organization, purpose, signedAt, sessionHash: tokenHash })),
    );
    return { organization, purpose, signedAt, sessionToken: "owner-session", signature: toBase64Url(new Uint8Array(signature)) };
  };
  const valid = await signed(now);
  const refused = "Worker grant is unavailable.";
  await expect(t.action(issue, valid)).rejects.toThrow(refused);
  expect(await (await t.fetch("/.well-known/jwks.json")).json()).toEqual({ keys: [] });
  const key = { version: 1, key: crypto.getRandomValues(new Uint8Array(32)) };
  const active = await workerSigningFixture("jive-sh", key);
  await t.run(async (ctx) => {
    await ctx.runMutation(fixtureStore, { value: { ...active, organizationId: setup.organizationId } });
  });
  const restoreVariables = rememberVariables(["CONNECTION_KEY"]);
  process.env["CONNECTION_KEY"] = "1:" + btoa(String.fromCharCode(...key.key));
  try {
    for (const bad of [
      { ...valid, signature: "swapped" },
      { ...valid, purpose: "intake" as const },
      { ...valid, sessionToken: "another-session" },
      await signed(now - 360_000),
    ]) {
      await expect(t.action(issue, bad)).rejects.toThrow(refused);
    }
    const grant = await t.action(issue, valid);
    expect(grant.deployment).toBe("https://fixture.convex.cloud");
    expect(grant.expiresAt).toBeLessThanOrEqual(now + 180_000);
    expect(tokenParts(grant.token).claims).toMatchObject({
      organization: "jive-sh",
      purpose: "work",
      device: setup.deviceId,
      workflows: ["skillRefinement", "skillRefinementRetries"],
    });
    expect(await (await t.fetch("/.well-known/jwks.json")).json()).toEqual({ keys: [active.publicKey] });
    await t.run(async (ctx) => {
      await ctx.runMutation(withdraw, { organizationId: setup.organizationId });
    });
    await expect(t.action(issue, valid)).rejects.toThrow(refused);
    expect(await (await t.fetch("/.well-known/jwks.json")).json()).toEqual({ keys: [] });
    const rotated = await workerSigningFixture("jive-sh", key);
    await t.run(async (ctx) => {
      await ctx.runMutation(fixtureStore, { value: { ...rotated, organizationId: setup.organizationId } });
    });
    expect(await (await t.fetch("/.well-known/jwks.json")).json()).toEqual({ keys: [rotated.publicKey] });
    expect((await t.action(issue, valid)).token).not.toBe(grant.token);
    await t.run((ctx) => ctx.db.patch(setup.organizationId, { convexServer: { hosting: "selfHosted", url: "https://fixture.example" } }));
    await expect(t.action(issue, valid)).rejects.toThrow(refused);
    await t.run((ctx) => ctx.db.patch(setup.organizationId, { convexServer: { hosting: "managed", team: 1, url: "https://fixture.convex.cloud" } }));
    await t.run((ctx) => ctx.db.patch(setup.membership, { role: "member" }));
    await expect(t.action(issue, valid)).rejects.toThrow(refused);
    await t.run((ctx) => ctx.db.patch(setup.membership, { role: "owner" }));
    await t.run((ctx) => ctx.db.patch(setup.deviceId, { signedOutAt: Date.now() }));
    await expect(t.action(issue, valid)).rejects.toThrow(refused);
  } finally {
    restoreVariables();
  }
});
