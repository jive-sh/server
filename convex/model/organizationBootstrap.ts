import { v } from "convex/values";

export const organizationBootstrapOutcome = v.union(
  v.object({ status: v.literal("submitted"), workerId: v.string() }),
  v.object({
    status: v.union(v.literal("blocked"), v.literal("refused"), v.literal("unknown")),
    reason: v.union(
      v.literal("computeConfiguration"),
      v.literal("targetChanged"),
      v.literal("targetNotEmpty"),
      v.literal("targetVerificationFailed"),
      v.literal("workerRefused"),
      v.literal("workerResponseUnknown"),
    ),
  }),
);

export const organizationBootstrap = v.union(
  v.object({ status: v.literal("queued"), url: v.string() }),
  v.object({ status: v.literal("claimed"), url: v.string(), claimedAt: v.number() }),
  ...organizationBootstrapOutcome.members,
);
