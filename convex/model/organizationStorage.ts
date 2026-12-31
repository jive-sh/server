import { v } from "convex/values";
import { snapshotTarget } from "./organizationSnapshot";

/**
 * What an organization's managed server stores, as Convex's dashboard usage endpoint last answered it
 * (`convexStorageUsage.ts`), and whether that endpoint accepts Jive's team access token. Read at most once an hour, in
 * the first `organizationSnapshots:refresh` of each UTC hour (`convex/organizationStorage.ts`).
 */

/** Bytes on one UTC day, given as that day's first instant. */
export const storageFigure = v.object({ bytes: v.number(), measuredOn: v.number() });

/** One row per organization. A kind Convex gave no day for is absent. Rewritten only when a figure changes. */
export const organizationStorage = {
  organizationId: v.id("organizations"),
  target: snapshotTarget,
  database: v.optional(storageFigure),
  file: v.optional(storageFigure),
  search: v.optional(storageFigure),
};

/**
 * How the dashboard usage endpoint last answered Jive's team access token: `accepted`, `refused` with Convex's HTTP
 * status, or `failed` (no answer in time, or one in a shape Jive doesn't read) with Jive's own reason. One row, written
 * on each hourly read. It never holds the token or Convex's reply.
 */
export const dashboardUsageAccessOutcome = v.union(
  v.object({ status: v.literal("accepted") }),
  v.object({ status: v.literal("refused"), httpStatus: v.number() }),
  v.object({ status: v.literal("failed"), reason: v.string() }),
);
export const dashboardUsageAccess = { checkedAt: v.number(), outcome: dashboardUsageAccessOutcome };

/** Storage is read in the first `organizationSnapshots:refresh` of each UTC hour, which runs every five minutes. */
export const isStorageReadDue = (now: number): boolean => new Date(now).getUTCMinutes() < 5;
