import { cronJobs } from "convex/server";
import { internal } from "./_generated/api";

const crons = cronJobs();

// The hour is one nobody is signing in at, and nothing depends on when it runs.
crons.daily("delete old login history", { hourUTC: 9, minuteUTC: 17 }, internal.linkedDevices.prune, {});

crons.interval("index public Jive package names", { minutes: 1 }, internal.packageIndex.refresh, {});

crons.hourly("delete old feedback activity", { minuteUTC: 47 }, internal.feedback.pruneActivity, {});

export default crons;
