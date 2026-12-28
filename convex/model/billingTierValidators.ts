import { v } from "convex/values";
import { measuredBilling } from "./organizationBilling";

/** Convex validators for organization billing tiers, Convex usage-limit sync state, and billing summaries. */

export const billingTier = v.union(v.literal("free"), v.literal("pro"), v.literal("scale"));

export const usageLimitKey = v.union(v.literal("database-io"), v.literal("function-calls"), v.literal("data-egress"), v.literal("query-mutation-compute"));

export const billingTierLimit = v.object({
  key: usageLimitKey,
  label: v.string(),
  unit: v.string(),
  window: v.literal("month"),
  warning: v.number(),
  disable: v.number(),
});

export const billingTierDefinition = v.object({
  id: billingTier,
  name: v.string(),
  description: v.string(),
  limits: v.array(billingTierLimit),
});

/** Persisted on `organizations` to track whether the organization's Convex deployment has its tier limits applied. */
export const storedUsageLimitsSync = v.union(
  v.object({
    status: v.literal("synced"),
    tier: billingTier,
    deploymentUrl: v.string(),
    syncedAt: v.number(),
  }),
  v.object({
    status: v.literal("failed"),
    tier: billingTier,
    deploymentUrl: v.string(),
    attemptedAt: v.number(),
    reason: v.string(),
  }),
);

/** Public sync status returned by `billing:organization`, scoped to the organization's current tier and deployment. */
export const publicUsageLimitsSync = v.union(
  v.object({ status: v.literal("synced"), syncedAt: v.number() }),
  v.object({ status: v.literal("pending") }),
  v.object({ status: v.literal("failed"), attemptedAt: v.number(), reason: v.string() }),
);

export const tierUsageMetric = v.object({
  key: usageLimitKey,
  label: v.string(),
  unit: v.string(),
  used: v.optional(v.number()),
  warning: v.number(),
  limit: v.number(),
});

export const organizationBillingUsage = v.union(
  v.object({
    status: v.literal("measured"),
    complete: v.boolean(),
    monthEndsAt: v.number(),
    sampledAt: v.number(),
    metrics: v.array(tierUsageMetric),
    lines: measuredBilling.fields.lines,
    projectedCost: v.optional(v.number()),
    prices: measuredBilling.fields.prices,
  }),
  v.object({ status: v.literal("loading") }),
  v.object({ status: v.literal("unavailable") }),
  v.object({ status: v.literal("ownersOnly") }),
);

export const organizationBillingSummary = v.union(
  v.object({ hosting: v.literal("none") }),
  v.object({ hosting: v.literal("selfHosted") }),
  v.object({
    hosting: v.literal("managed"),
    tier: billingTier,
    tiers: v.array(billingTierDefinition),
    limitsSync: publicUsageLimitsSync,
    usage: organizationBillingUsage,
  }),
);
