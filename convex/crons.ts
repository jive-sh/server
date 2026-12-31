import { cronJobs } from "convex/server";
import { internal } from "./_generated/api";
import { refreshWorkflowCatalog } from "./model/workflowCatalogReferences";

const crons = cronJobs();

// The hour is one nobody is signing in at, and nothing depends on when it runs.
crons.daily("delete old login history", { hourUTC: 9, minuteUTC: 17 }, internal.linkedDevices.prune, {});

crons.interval("index public npm package names", { minutes: 1 }, internal.packageIndex.refresh, {});
crons.interval("read published CLI inputs", { minutes: 30 }, internal.workflowCatalogSync.refreshCompletions, {});
crons.interval("read published workflow definitions", { minutes: 30 }, refreshWorkflowCatalog, {});

crons.hourly("delete old feedback activity", { minuteUTC: 47 }, internal.feedback.pruneActivity, {});
crons.hourly("delete expired pending git-host handoffs", { minuteUTC: 23 }, internal.pendingGitHostConnections.pruneExpired, {});

// Convex's usage API has no documented update interval. Figures are display only (Convex enforces the limits), so hourly is
// enough; the hourly run also reads storage, and the rollover run clears the old month at once.
crons.hourly("refresh organization billing", { minuteUTC: 2 }, internal.organizationSnapshots.refresh, { readsStorage: true });
crons.monthly("roll over organization billing", { day: 1, hourUTC: 0, minuteUTC: 0 }, internal.organizationSnapshots.refresh, { readsStorage: false });
// Applies a usage limit Convex refused (its monthly count resets on the 1st at 00:00 UTC, so the first run of a month is
// 00:05), couldn't be reached for, or lost. A run where every limit is already set costs one Convex list call per
// organization and writes nothing.
crons.hourly("apply organization usage limits", { minuteUTC: 5 }, internal.billing.syncAllOrganizationLimits, {});

crons.interval("heartbeat organization session sync", { minutes: 2 }, internal.sessionSync.enqueueHeartbeats, {});
crons.interval("restart lost organization session sync deliveries", { minutes: 1 }, internal.sessionSync.resumeStalledDeliveries, {});

export default crons;
