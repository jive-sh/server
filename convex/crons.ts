import { cronJobs } from "convex/server";
import { internal } from "./_generated/api";

const crons = cronJobs();

// The hour is one nobody is signing in at, and nothing depends on when it runs.
crons.daily("delete old login history", { hourUTC: 9, minuteUTC: 17 }, internal.linkedDevices.prune, {});

export default crons;
