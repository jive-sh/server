import { expect, test } from "bun:test";
import { actionGeneric } from "convex/server";
import { v } from "convex/values";
import { convexTest } from "convex-test";
import { jiraIdentity } from "jive-connector-jira";
import { api, components } from "../convex/_generated/api";
import schema from "../convex/schema";
import { sha256Hex } from "../convex/model/tokens";
import jiraSchema from "../node_modules/jive-connector-jira/dist/component/schema";
import { firstOf, nthOf } from "./support/calls";

test("only the selected organization's owner can forward an extension authorization to Jira", async () => {
  const t = convexTest(schema, {
    "../convex/_generated/api.js": () => import("../convex/_generated/api.js"),
    "../convex/connections.ts": () => import("../convex/connections"),
  });
  const forwarded: Array<{ organization: string; reach: string[]; blob: string; requested: Array<{ provider: string; resourceType: string }> }> = [];
  t.registerComponent("taskBoardJira", jiraSchema, {
    "../jira/_generated/api.ts": () => import("../node_modules/jive-connector-jira/dist/component/_generated/api"),
    "../jira/connection.ts": async () => ({
      types: (await import("../node_modules/jive-connector-jira/dist/component/connection")).types,
      connect: actionGeneric({
        args: {
          organization: v.string(),
          reach: v.array(v.string()),
          blob: v.string(),
          requested: v.array(v.object({ provider: v.string(), resourceType: v.string() })),
        },
        handler: async (_ctx, args) => {
          forwarded.push(args);
          return { status: "connected", connection: "test-connection", account: { id: "test-account", name: "Jira account" } };
        },
      }),
    }),
  });
  const tokens = ["jira-test-owner", "jira-test-member"] as const;
  const hashes = await Promise.all(tokens.map(sha256Hex));
  const organization = await t.run(async ({ db }) => {
    const selected = await db.insert("organizations", { name: "selected-org", seeded: true });
    await db.insert("organizations", { name: "another-org", seeded: true });
    for (const [index, role] of (["owner", "member"] as const).entries()) {
      const accountId = await db.insert("accounts", { username: role, webAuthnUserId: role, createdAt: Date.now() });
      await db.insert("sessions", { accountId, tokenHash: nthOf(hashes, index), origin: "browser", createdAt: Date.now(), expiresAt: Date.now() + 60_000 });
      await db.insert("organizationMemberships", { organizationId: selected, accountId, role });
    }
    return selected;
  });
  const blob = JSON.stringify({ code: "fake-code", codeVerifier: "a".repeat(43) });
  const connect = (sessionToken: string, organizationName: string, proof = blob) =>
    t.action(api.connections.connectJira, { sessionToken, organizationName, blob: proof });

  expect(jiraIdentity).toEqual({
    system: "jira",
    name: "Jira",
    connectHosts: ["extension"],
    signIn: { _tag: "Offered", declaration: { inputs: [], steps: [{ kind: "oauth-pkce" }, { kind: "done" }] } },
    reach: "account",
    passkeySites: [],
  });
  const types = await t.query(components.taskBoardJira.connection.types, {});
  expect(types.map(({ provider, type }) => ({ provider, type }))).toEqual([
    { provider: "task-board", type: "board" },
    { provider: "task-board", type: "task" },
  ]);
  expect(await connect("invalid", "selected-org")).toMatchObject({ status: "refused" });
  expect(await connect(nthOf(tokens, 1), "selected-org")).toMatchObject({ status: "refused" });
  expect(await connect(firstOf(tokens), "another-org")).toMatchObject({ status: "refused" });
  expect(await connect(firstOf(tokens), "selected-org", JSON.stringify({ accessToken: "fake-token" }))).toMatchObject({ status: "refused" });
  expect(forwarded).toEqual([]);
  expect(await connect(firstOf(tokens), "selected-org")).toEqual({ status: "connected", account: "Jira account" });
  expect(forwarded).toEqual([
    {
      organization,
      reach: ["*"],
      blob,
      requested: [
        { provider: "task-board", resourceType: "board" },
        { provider: "task-board", resourceType: "task" },
      ],
    },
  ]);
});
