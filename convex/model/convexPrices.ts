/**
 * Convex's published prices for the plan Jive's team is on, the one table every cost is worked out from. Its team's
 * audit log records one subscription, to Professional, on 2026-10-26. The prices are the page's US ones; every
 * deployment Jive creates is in `aws-us-east-1`. Included amounts are the whole team's each month.
 */
export interface ConvexPrice {
  readonly label: string;
  readonly unit: string;
  /**
   * The names `get_current_usage` reports this under, added together; none for what Convex reports no figure of.
   * `actionComputeCpuGbHours` is in no price: it replaces the Convex runtime's figure on plans other than this one.
   */
  readonly metrics: ReadonlyArray<string>;
  readonly included: number;
  /** Dollars for each `per` units past what is included. */
  readonly dollars: number;
  readonly per: number;
}

export const CONVEX_PRICES: { readonly url: string; readonly readOn: string; readonly plan: string; readonly prices: ReadonlyArray<ConvexPrice> } = {
  url: "https://www.convex.dev/pricing",
  readOn: "2026-12-01",
  plan: "Professional",
  prices: [
    { label: "Function calls", unit: "calls", metrics: ["functionCalls"], included: 25_000_000, dollars: 2, per: 1_000_000 },
    { label: "Query and mutation compute", unit: "GB-hours", metrics: ["queryMutationComputeGbHours"], included: 0, dollars: 0, per: 1 },
    { label: "Action compute", unit: "GB-hours", metrics: ["actionComputeConvexGbHours", "actionComputeNodeJsGbHours"], included: 250, dollars: 0.3, per: 1 },
    { label: "Database I/O", unit: "GB", metrics: ["databaseIoGb"], included: 50, dollars: 0.2, per: 1 },
    { label: "Data egress", unit: "GB", metrics: ["dataEgressGb"], included: 50, dollars: 0.12, per: 1 },
    { label: "Search queries", unit: "query-GB", metrics: ["searchQueryGb"], included: 50_000, dollars: 0.1, per: 1_000 },
    { label: "AI Gateway", unit: "USD", metrics: ["aiGatewayCostDollars"], included: 0, dollars: 1, per: 1 },
    { label: "Database storage", unit: "GB", metrics: [], included: 50, dollars: 0.2, per: 1 },
    { label: "File storage", unit: "GB", metrics: [], included: 100, dollars: 0.03, per: 1 },
    { label: "Search storage", unit: "GB", metrics: [], included: 1, dollars: 0.5, per: 1 },
  ],
};
