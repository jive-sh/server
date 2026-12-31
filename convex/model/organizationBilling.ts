import { v, type Infer } from "convex/values";
import { Array as Arr, Option, pipe } from "effect";
import type { CurrentMonthUsage } from "./convexDeploymentUsage";
import { CONVEX_PRICES, type ConvexPrice } from "./convexPrices";
import type { ProjectStorage } from "./convexStorageUsage";
import { optionalField } from "./optionalField";

/**
 * What an organization's managed server used this calendar month (UTC) and what that comes to by the month's end
 * (`organizations:billing`): its use so far carried to the end at the same rate, at Convex's published prices
 * (`convexPrices.ts`) after the plan's included amounts. A figure Convex doesn't report is absent, never 0.
 */

const billingLine = v.object({
  label: v.string(),
  unit: v.string(),
  value: v.optional(v.number()),
  /** Absent where the plan includes none. */
  included: v.optional(v.number()),
  projectedValue: v.optional(v.number()),
  /** US dollars. */
  projectedCost: v.optional(v.number()),
  /** For a storage line: the UTC day Convex measured `value` on, as that day's first instant. */
  measuredOn: v.optional(v.number()),
});

export const measuredBilling = v.object({
  status: v.literal("measured"),
  /** False while Convex hasn't loaded the whole month, so the figures may be too low. */
  complete: v.boolean(),
  monthEndsAt: v.number(),
  lines: v.array(billingLine),
  /** US dollars: the sum of the lines that have a cost. Absent when a metric this plan bills is missing from Convex's answer. */
  projectedCost: v.optional(v.number()),
  prices: v.object({ url: v.string(), readOn: v.string(), plan: v.string() }),
});

const costOf = ({ included, dollars, per }: ConvexPrice, amount: number): number => (Math.max(0, amount - included) / per) * dollars;

export function billingOf(input: { readonly usage: CurrentMonthUsage; readonly now: number }): Infer<typeof measuredBilling> {
  const now = new Date(input.now);
  const monthStartsAt = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1);
  const monthEndsAt = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1);
  // A month's first instant has no elapsed time to carry forward.
  const carry = input.now > monthStartsAt ? (monthEndsAt - monthStartsAt) / (input.now - monthStartsAt) : 1;
  const reported = new Map(input.usage.metrics.map(({ metric, currentMonth }) => [metric, currentMonth]));
  const lines = CONVEX_PRICES.prices.map((price): Infer<typeof billingLine> => {
    const named = { label: price.label, unit: price.unit, ...(price.included === 0 ? {} : { included: price.included }) };
    const used = Arr.getSomes(price.metrics.map((metric) => Option.fromUndefinedOr(reported.get(metric))));
    if (price.metrics.length === 0 || used.length < price.metrics.length) return named;
    const value = used.reduce((sum, amount) => sum + amount, 0);
    return { ...named, value, projectedValue: value * carry, projectedCost: costOf(price, value * carry) };
  });
  const missing = CONVEX_PRICES.prices.some(({ metrics }) => metrics.some((metric) => !reported.has(metric)));
  const costs = Arr.getSomes(lines.map((line) => Option.fromUndefinedOr(line.projectedCost)));
  return {
    status: "measured",
    complete: input.usage.seedStatus === "complete",
    monthEndsAt,
    lines,
    ...(missing ? {} : { projectedCost: costs.reduce((sum, cost) => sum + cost, 0) }),
    prices: { url: CONVEX_PRICES.url, readOn: CONVEX_PRICES.readOn, plan: CONVEX_PRICES.plan },
  };
}

const BYTES_PER_GB = 1024 ** 3;

/** A storage figure older than this is shown as unknown, so a refused or failing read leaves no stale figure on the page. */
export const STORAGE_FIGURE_SHOWN_FOR_MS = 3 * 24 * 60 * 60 * 1000;

/**
 * `billing` with its storage lines filled from what Convex last measured (`model/organizationStorage.ts`): each in GB as
 * Convex's dashboard shows it (1 GB = 1024³ bytes), with the day it was measured. Storage is held, not used up, so its
 * month-end value is the figure itself. A storage line's cost joins the total when the total is known. No figure, or one
 * older than `STORAGE_FIGURE_SHOWN_FOR_MS`, leaves its line as it was: unknown.
 */
export function withStorage(
  billing: Infer<typeof measuredBilling>,
  input: { readonly maybeStorage: Option.Option<ProjectStorage>; readonly now: number },
): Infer<typeof measuredBilling> {
  const priceByLabel = new Map(CONVEX_PRICES.prices.map((price) => [price.label, price]));
  const filled = billing.lines.map((line) => {
    const maybePrice = Option.fromUndefinedOr(priceByLabel.get(line.label));
    const maybeFigure = pipe(
      Option.flatMap(maybePrice, ({ storage }) => storage),
      Option.flatMap((kind) => Option.flatMap(input.maybeStorage, (storage) => storage[kind])),
      Option.filter(({ measuredOn }) => input.now - measuredOn <= STORAGE_FIGURE_SHOWN_FOR_MS),
    );
    if (Option.isNone(maybePrice) || Option.isNone(maybeFigure)) return { line, maybeStorageCost: Option.none<number>() };
    const value = maybeFigure.value.bytes / BYTES_PER_GB;
    const projectedCost = costOf(maybePrice.value, value);
    return {
      line: { ...line, value, projectedValue: value, projectedCost, measuredOn: maybeFigure.value.measuredOn },
      maybeStorageCost: Option.some(projectedCost),
    };
  });
  const storageCost = Arr.getSomes(filled.map(({ maybeStorageCost }) => maybeStorageCost)).reduce((sum, cost) => sum + cost, 0);
  return {
    ...billing,
    lines: filled.map(({ line }) => line),
    ...optionalField(
      "projectedCost",
      Option.map(Option.fromUndefinedOr(billing.projectedCost), (total) => total + storageCost),
    ),
  };
}
