import { v } from "convex/values";
import { internalQuery, mutation } from "./_generated/server";
import { resolveSession } from "./model/sessions";
import { sha256Hex } from "./model/tokens";
import { appCrashReport, runningVersion } from "./schema";

const MAX_AGE_MS = 7 * 24 * 60 * 60_000;
const trim = (value: string) => value.slice(0, 80);

/** An Android installation can attach a diagnostic only to its already linked device. */
export const record = mutation({
  args: { sessionToken: v.string(), deviceSecret: v.string(), report: appCrashReport },
  returns: v.boolean(),
  handler: async ({ db }, { sessionToken, deviceSecret, report }) => {
    if (!/^[A-Za-z0-9_-]{43}$/.test(deviceSecret)) return false;
    const session = await resolveSession(db, sessionToken);
    if (session?.deviceId === undefined) return false;
    const device = await db.get(session.deviceId);
    if (device?.kind !== "phone" || device.accountId !== session.accountId
      || device.secretHash !== await sha256Hex(deviceSecret)) return false;

    const now = Date.now();
    if (!Number.isSafeInteger(report.at) || report.at > now + 5 * 60_000 || report.at <= now - MAX_AGE_MS) return true;
    const recent = (device.appCrashReports ?? []).filter(({ at }) => at > now - MAX_AGE_MS);
    const previous = recent.find(({ kind }) => kind === report.kind);
    if (previous !== undefined && previous.at > report.at) return true;
    await db.patch(device._id, { appCrashReports: [
      ...recent.filter(({ kind }) => kind !== report.kind),
      {
        kind: report.kind, at: report.at, runtime: trim(report.runtime),
        ...(report.release === undefined ? {} : { release: trim(report.release) }),
        ...(report.updateId === undefined ? {} : { updateId: trim(report.updateId) }),
        stack: report.stack.slice(0, 12).map((frame) => frame.slice(0, 160)),
      },
    ] });
    return true;
  },
});

/** Private deployment diagnostics. Read one account on demand, via the encrypted diagnostics workflow. */
export const forPhoneCheckIns = internalQuery({
  args: { username: v.string() },
  returns: v.array(v.object({
    lastCheckInAt: v.number(),
    running: v.optional(runningVersion),
    reports: v.array(appCrashReport),
  })),
  handler: async ({ db }, { username }) => {
    const account = await db.query("accounts").withIndex("by_username", (q) => q.eq("username", username)).unique();
    if (account === null) return [];
    const devices = await db.query("linkedDevices").withIndex("by_account", (q) => q.eq("accountId", account._id)).collect();
    const cutoff = Date.now() - MAX_AGE_MS;
    return devices.flatMap(({ kind, lastCheckInAt, running, appCrashReports }) =>
      kind !== "phone" || lastCheckInAt === undefined ? [] : [{
        lastCheckInAt,
        ...(running === undefined ? {} : { running }),
        reports: (appCrashReports ?? []).filter(({ at }) => at > cutoff),
      }]).sort((a, b) => b.lastCheckInAt - a.lastCheckInAt);
  },
});
