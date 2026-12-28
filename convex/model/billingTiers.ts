import { Option } from "effect";
import {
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
} from "../../client-exports";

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
};

/** The organization's active billing tier: explicit stored tier, preconfigured tier for known orgs, or Free. */
export const effectiveBillingTier = (input: { readonly name: string; readonly maybeBillingTier: Option.Option<BillingTierId> }): BillingTierId =>
  Option.getOrElse(input.maybeBillingTier, () =>
    Option.getOrElse(Option.fromUndefinedOr(PRECONFIGURED_ORGANIZATION_TIERS[input.name]), () => DEFAULT_BILLING_TIER),
  );
