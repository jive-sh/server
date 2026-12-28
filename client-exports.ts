/** Choices shared by the account preference validators and every client. */
export const APPEARANCE_CHOICES = ["system", "light", "dark"] as const;
export const LOOK_NAMES = ["ink", "slate", "paper", "terminal", "bloom", "bold"] as const;
export const TAB_STYLES = ["flat", "boxed"] as const;

/** Organization billing tiers and monthly usage limits shared with `@jive-sh/app`. */
export {
  BILLING_TIERS,
  BILLING_TIER_IDS,
  DEFAULT_BILLING_TIER,
  PRECONFIGURED_ORGANIZATION_TIERS,
  USAGE_LIMIT_KEYS,
  USAGE_LIMIT_METRICS,
  USAGE_LIMIT_WINDOW,
  WARNING_THRESHOLD_RATIO,
  billingTierById,
  isBillingTierId,
  type BillingTierDefinition,
  type BillingTierId,
  type BillingTierLimit,
  type UsageLimitKey,
  type UsageLimitMetricMeta,
  type UsageLimitWindow,
} from "./convex/model/billingTiers";
