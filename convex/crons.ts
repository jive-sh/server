import { cronJobs } from "convex/server";
import { internal } from "./_generated/api";
import { refreshWorkflowCatalog } from "./model/workflowCatalogReferences";

const crons = cronJobs();

// The hour is one nobody is signing in at, and nothing depends on when it runs.
crons.daily("delete old login history", { hourUTC: 9, minuteUTC: 17 }, internal.linkedDevices.prune, {});

crons.interval("index public npm package names", { minutes: 1 }, internal.packageIndex.refresh, {});
crons.interval("read published CLI inputs", { minutes: 5 }, internal.workflowCatalogSync.refreshCompletions, {});
crons.interval("read published workflow definitions", { minutes: 5 }, refreshWorkflowCatalog, {});

crons.hourly("delete old feedback activity", { minuteUTC: 47 }, internal.feedback.pruneActivity, {});
crons.hourly("delete expired pending git-host handoffs", { minuteUTC: 23 }, internal.pendingGitHostConnections.pruneExpired, {});

// Convex's usage API has no documented update interval. Bound polling at the server and refresh at UTC rollover.
crons.interval("refresh organization billing", { minutes: 5 }, internal.organizationSnapshots.refresh, {});
crons.monthly("roll over organization billing", { day: 1, hourUTC: 0, minuteUTC: 0 }, internal.organizationSnapshots.refresh, {});

crons.interval("heartbeat organization session sync", { minutes: 2 }, internal.sessionSync.enqueueHeartbeats, {});
crons.interval("restart lost organization session sync deliveries", { minutes: 1 }, internal.sessionSync.resumeStalledDeliveries, {});

export default crons;
