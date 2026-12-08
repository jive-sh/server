import { expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { componentsGeneric, makeFunctionReference } from "convex/server";
import type { FunctionReference } from "convex/server";
import { v } from "convex/values";
import schema from "../convex/schema";
import accountKeysSchema from "../convex/components/accountKeys/schema";
import { mutation, query } from "../convex/components/accountKeys/_generated/server";
import { workerRequestMessage } from "../convex/model/workerGrants";
import { fromBase64Url, sha256Hex, toBase64Url } from "../convex/model/tokens";
import { workerSigningFixture } from "./worker-signing-fixture";

/**
 * Jive's one access token key, on convex-test: made once however many first requests race, never a worker key, and
 * worker grants and the worker key's place in the JWKS stay as they were.
 */

const accessToken = makeFunctionReference<"action">("organizations:accessToken");
const workerToken = makeFunctionReference<"action">("organizations:workerToken");
const fixtureModule = {
  seedWorkerKey: mutation({ args: { value: v.any() }, handler: (ctx, { value }) => ctx.db.insert("workerSigningKeys", value) }),
  counts: query({
    args: {},
    handler: async (ctx) => ({
      workerSigningKeys: (await ctx.db.query("workerSigningKeys").collect()).length,
      accessTokenSigningKeys: (await ctx.db.query("accessTokenSigningKeys").collect()).length,
    }),
  }),
};
const fixture = (name: keyof typeof fixtureModule) => componentsGeneric().accountKeys.fixture![name] as unknown as FunctionReference<"mutation" | "query", "internal">;
const headerOf = (token: string) => JSON.parse(new TextDecoder().decode(fromBase64Url(token.split(".")[0]!)));

test("the first access tokens make one key, apart from worker keys, and worker grants and their JWKS stay as they were", async () => {
  const t = convexTest(schema, {
    "../convex/_generated/api.js": () => import("../convex/_generated/api.js"),
    "../convex/organizations.ts": () => import("../convex/organizations"),
    "../convex/http.ts": () => import("../convex/http"),
  });
  t.registerComponent("accountKeys", accountKeysSchema, {
    "../convex/components/accountKeys/_generated/server.ts": () => import("../convex/components/accountKeys/_generated/server"),
    "../convex/components/accountKeys/_generated/api.ts": () => import("../convex/components/accountKeys/_generated/api"),
    "../convex/components/accountKeys/workerSigningKeys.ts": () => import("../convex/components/accountKeys/workerSigningKeys"),
    "../convex/components/accountKeys/accessTokenSigningKey.ts": () => import("../convex/components/accountKeys/accessTokenSigningKey"),
    "../convex/components/accountKeys/fixture.ts": async () => fixtureModule,
  });
  const sealing = { version: 1, key: crypto.getRandomValues(new Uint8Array(32)) };
  const previous = process.env["CONNECTION_KEY"];
  process.env["CONNECTION_KEY"] = "1:" + btoa(String.fromCharCode(...sealing.key));
  try {
    const machine = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const machinePublicKey = toBase64Url(new Uint8Array(await crypto.subtle.exportKey("raw", machine.publicKey)));
    const tokenHash = await sha256Hex("owner-session");
    const now = Date.now();
    const setup = await t.run(async (ctx) => {
      const accountId = await ctx.db.insert("accounts", { username: "owner", webAuthnUserId: "owner", createdAt: now });
      const deviceId = await ctx.db.insert("linkedDevices", { accountId, kind: "computer", nickname: "fixture", publicKey: machinePublicKey, trusted: false, firstSeenAt: now });
      await ctx.db.insert("sessions", { accountId, deviceId, tokenHash, origin: "signInRequest", createdAt: now, expiresAt: now + 180_000 });
      const organizationId = await ctx.db.insert("organizations", { name: "jive-sh", convexServer: { hosting: "managed", team: 1, url: "https://fixture.convex.cloud" } });
      await ctx.db.insert("organizationMemberships", { organizationId, accountId, role: "owner" });
      return { organizationId, deviceId };
    });
    const counts = () => t.run((ctx) => ctx.runQuery(fixture("counts") as FunctionReference<"query", "internal">, {})) as Promise<{ workerSigningKeys: number; accessTokenSigningKeys: number }>;
    const jwks = async () => (await (await t.fetch("/.well-known/jwks.json")).json()) as { keys: Array<{ kid: string }> };
    const signedWorkerRequest = async () => {
      const signedAt = Date.now();
      const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, machine.privateKey, new TextEncoder().encode(
        workerRequestMessage({ organization: "jive-sh", purpose: "work", signedAt, sessionHash: tokenHash }),
      ));
      return { organization: "jive-sh", purpose: "work", signedAt, sessionToken: "owner-session", signature: toBase64Url(new Uint8Array(signature)) };
    };

    expect(await jwks()).toEqual({ keys: [] });
    const first = await Promise.all([1, 2, 3].map(() => t.action(accessToken, { sessionToken: "owner-session", organization: "jive-sh" })));
    const kids = new Set(first.map(({ token }) => headerOf(token).kid));
    expect(kids.size).toBe(1);
    expect(await counts()).toEqual({ workerSigningKeys: 0, accessTokenSigningKeys: 1 });
    const accessKid = [...kids][0]!;
    expect((await jwks()).keys.map(({ kid }) => kid)).toEqual([accessKid]);
    const claims = (token: string) => JSON.parse(new TextDecoder().decode(fromBase64Url(token.split(".")[1]!)));
    expect(claims(first[0]!.token)).not.toHaveProperty("devicePublicKey");
    const deviceArgs = { sessionToken: "owner-session", organization: "jive-sh", deviceBound: true };
    const bound = await t.action(accessToken, deviceArgs);
    expect(bound.workerDeployment).toBe("https://fixture.convex.cloud");
    expect(claims(bound.token)).toMatchObject({
      device: setup.deviceId, deviceName: "fixture", devicePublicKey: machinePublicKey, deviceExpiresAt: bound.expiresAt,
    });
    expect(bound.expiresAt).toBeLessThanOrEqual(now + 180_000);

    // No worker key: worker grants are refused as before, and asking for access tokens made none.
    await expect(t.action(workerToken, await signedWorkerRequest())).rejects.toThrow("Worker grant is unavailable.");
    expect(await counts()).toEqual({ workerSigningKeys: 0, accessTokenSigningKeys: 1 });

    // With jive-sh's worker key, the JWKS serves it first as before, worker grants use it, and access tokens don't.
    const workerKey = await workerSigningFixture("jive-sh", sealing);
    await t.run(async (ctx) => { await ctx.runMutation(fixture("seedWorkerKey") as FunctionReference<"mutation", "internal">, { value: { ...workerKey, organizationId: setup.organizationId } }); });
    expect((await jwks()).keys).toEqual([workerKey.publicKey, expect.objectContaining({ kid: accessKid })]);
    expect(headerOf((await t.action(workerToken, await signedWorkerRequest())).token).kid).toBe(workerKey.keyId);
    expect(headerOf((await t.action(accessToken, { sessionToken: "owner-session", organization: "jive-sh" })).token).kid).toBe(accessKid);
    expect(await counts()).toEqual({ workerSigningKeys: 1, accessTokenSigningKeys: 1 });
    await t.run(ctx => ctx.db.patch(setup.deviceId, { signedOutAt: Date.now() }));
    await expect(t.action(accessToken, deviceArgs)).rejects.toThrow("no active linked computer key");
  } finally {
    if (previous === undefined) delete process.env["CONNECTION_KEY"];
    else process.env["CONNECTION_KEY"] = previous;
  }
});
