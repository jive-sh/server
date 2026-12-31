import { v, type Infer } from "convex/values";
import { Array as Arr, Option, Struct } from "effect";
import type { Doc } from "./_generated/dataModel";
import { internalQuery, mutation } from "./_generated/server";
import { phonesAndBrowsersOf } from "./model/linkedDevices";
import { optionalField } from "./model/optionalField";
import { deviceOfSession } from "./model/sessionAdmins";
import { liveSession } from "./model/sessions";
import { sha256Hex } from "./model/tokens";
import { accountShowing } from "./model/usernames";
import { appCrashReport, runningVersion } from "./schema";

const MAX_AGE_MS = 7 * 24 * 60 * 60_000;
const trim = (value: string) => value.slice(0, 80);

/** The device's reports since `cutoff`. */
const reportsSince = (device: Doc<"linkedDevices">, cutoff: number): ReadonlyArray<Infer<typeof appCrashReport>> =>
  Option.getOrElse(Option.fromUndefinedOr(device.appCrashReports), () => []).filter(({ at }) => at > cutoff);

/** An Android installation can attach a diagnostic only to its already linked device. */
export const record = mutation({
  args: { sessionToken: v.string(), deviceSecret: v.string(), report: appCrashReport },
  returns: v.boolean(),
  handler: async ({ db }, { sessionToken, deviceSecret, report }) => {
    if (!/^[A-Za-z0-9_-]{43}$/.test(deviceSecret)) return false;
    const maybeSession = await liveSession(db, sessionToken);
    if (Option.isNone(maybeSession)) return false;
    const secretHash = await sha256Hex(deviceSecret);
    const maybePhone = Option.filter(
      await deviceOfSession(db, maybeSession.value),
      (device) => device.kind === "phone" && Option.contains(Option.fromUndefinedOr(device.secretHash), secretHash),
    );
    if (Option.isNone(maybePhone)) return false;
    const phone = maybePhone.value;

    const now = Date.now();
    if (!Number.isSafeInteger(report.at) || report.at > now + 5 * 60_000 || report.at <= now - MAX_AGE_MS) return true;
    const recent = reportsSince(phone, now - MAX_AGE_MS);
    if (recent.some(({ kind, at }) => kind === report.kind && at > report.at)) return true;
    await db.patch(phone._id, {
      appCrashReports: [
        ...recent.filter(({ kind }) => kind !== report.kind),
        {
          kind: report.kind,
          at: report.at,
          runtime: trim(report.runtime),
          ...optionalField("release", Option.map(Option.fromUndefinedOr(report.release), trim)),
          ...optionalField("updateId", Option.map(Option.fromUndefinedOr(report.updateId), trim)),
          stack: report.stack.slice(0, 12).map((frame) => frame.slice(0, 160)),
        },
      ],
    });
    return true;
  },
});

/** Private deployment diagnostics. Read one account on demand, via the encrypted diagnostics workflow. */
export const forPhoneCheckIns = internalQuery({
  args: { username: v.string() },
  returns: v.array(
    v.object({
      lastCheckInAt: v.number(),
      running: v.optional(runningVersion),
      reports: v.array(appCrashReport),
    }),
  ),
  handler: async ({ db }, { username }) => {
    const maybeAccount = await accountShowing(db, username);
    if (Option.isNone(maybeAccount)) return [];
    // A phone that checked in holds a secret, so the rows of sign-ins that never checked in are not read.
    const devices = await phonesAndBrowsersOf(db, maybeAccount.value._id);
    const cutoff = Date.now() - MAX_AGE_MS;
    const phones = devices
      .filter(({ kind }) => kind === "phone")
      .map((phone) =>
        Option.map(Option.fromUndefinedOr(phone.lastCheckInAt), (lastCheckInAt) => ({
          lastCheckInAt,
          ...Struct.pick(phone, ["running"]),
          reports: [...reportsSince(phone, cutoff)],
        })),
      );
    return Arr.getSomes(phones).sort((a, b) => b.lastCheckInAt - a.lastCheckInAt);
  },
});
