import { cronJobs } from "convex/server";
import { internal } from "./_generated/api";

const crons = cronJobs();

// The hour is one nobody is signing in at, and nothing depends on when it runs.
crons.daily("delete old login history", { hourUTC: 9, minuteUTC: 17 }, internal.linkedDevices.prune, {});

crons.hourly("collect public workflows", { minuteUTC: 23 }, internal.workflows.refresh, {});

crons.hourly("delete old feedback activity", { minuteUTC: 47 }, internal.feedback.pruneActivity, {});

crons.hourly("refresh connector categories", { minuteUTC: 41 }, internal.connectorCategories.refresh, {});

export default crons;
