import { expect, test } from "bun:test";
import { Option } from "effect";
import { convexTest } from "convex-test";
import { api, internal } from "../convex/_generated/api";
import { insertAccountSession } from "../convex/model/sessions";
import { sha256Hex } from "../convex/model/tokens";
import schema from "../convex/schema";

const modules = {
  "../convex/_generated/api.js": () => import("../convex/_generated/api.js"),
  "../convex/appCrashReports.ts": () => import("../convex/appCrashReports"),
};

test("phone diagnostics require the device's live session and secret, and keep the most recent report of each kind", async () => {
  const t = convexTest(schema, modules);
  const sessionToken = "phone-session";
  const deviceSecret = "a".repeat(43);
  const now = Date.now();
  const running = { release: "0.53.0", app: { runtime: "0.5.0" } };
  await t.run(async ({ db }) => {
    const accountId = await db.insert("accounts", { username: "original-name", chosenUsername: "phone-owner", webAuthnUserId: "owner", createdAt: now });
    await db.insert("usernames", { name: "phone-owner", accountId });
    const deviceId = await db.insert("linkedDevices", {
      accountId,
      kind: "phone",
      secretHash: await sha256Hex(deviceSecret),
      trusted: false,
      firstSeenAt: now,
      lastCheckInAt: now,
      running,
    });
    await insertAccountSession(db, {
      accountId,
      deviceId,
      tokenHash: await sha256Hex(sessionToken),
      origin: "browser",
      maybePasskeyId: Option.none(),
      maybeAddsPasskey: Option.none(),
      maybeSealedOrgMaster: Option.none(),
    });
  });
  const report = {
    kind: "workflow-render" as const,
    at: now,
    release: running.release,
    runtime: running.app.runtime,
    stack: ["WorkflowList (index.android.bundle:1:241)"],
  };
  const base = { sessionToken, deviceSecret, report };
  expect(await t.mutation(api.appCrashReports.record, { ...base, deviceSecret: "b".repeat(43) })).toBe(false);
  expect(await t.mutation(api.appCrashReports.record, { ...base, sessionToken: "other-session" })).toBe(false);
  expect(await t.mutation(api.appCrashReports.record, base)).toBe(true);
  expect(await t.mutation(api.appCrashReports.record, { ...base, report: { ...report, at: now - 1, stack: [] } })).toBe(true);
  expect(await t.query(internal.appCrashReports.forPhoneCheckIns, { username: "phone-owner" })).toEqual([{ lastCheckInAt: now, running, reports: [report] }]);
  expect(await t.query(internal.appCrashReports.forPhoneCheckIns, { username: "other-account" })).toEqual([]);
});
