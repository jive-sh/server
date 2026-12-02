import { v, type Infer } from "convex/values";
import { Effect, Option, Result, Schema, SchemaIssue, pipe } from "effect";

/**
 * A Convex deployment's usage this calendar month (UTC), from Convex's Deployment API
 * (`GET <deployment URL>/api/v1/get_current_usage`, beta: https://docs.convex.dev/deployment-api/get-current-usage).
 * Convex bills Jive's team as one bill; each deployment reports its own usage, so this is what one managed organization
 * costs. A metric whose unit is `dollars` is an amount of money. `seedStatus` is how far Convex has loaded the
 * deployment's earlier usage: below `complete`, the figures may be too low.
 */
export const currentMonthUsage = v.object({
  seedStatus: v.string(),
  metrics: v.array(v.object({ metric: v.string(), unit: v.string(), currentMonth: v.number() })),
});
export type CurrentMonthUsage = Infer<typeof currentMonthUsage>;

/** Jive's team and its token, which its organizations' servers are read with, or none when this deployment has no Convex team. */
export function usageReader(): Option.Option<{ readonly team: number; readonly token: string }> {
  const token = process.env.CONVEX_TEAM_ACCESS_TOKEN;
  const team = Number(process.env.CONVEX_TEAM_ID);
  return token === undefined || token.trim() === "" || !Number.isInteger(team) || team <= 0 ? Option.none() : Option.some({ team, token: token.trim() });
}

const UsageAnswer = Schema.Struct({
  seedStatus: Schema.String,
  metrics: Schema.Record(Schema.String, Schema.Struct({ unit: Schema.String, usage: Schema.Struct({ current_month: Schema.Number }) })),
});
const formatIssue = SchemaIssue.makeFormatterDefault();

/** Reads the deployment's usage with `token` (a team access token of its team, or one of its deploy keys). Never puts the token in an error. */
export async function readCurrentMonthUsage(input: { readonly deploymentUrl: string; readonly token: string }): Promise<CurrentMonthUsage> {
  const response = await fetch(`${input.deploymentUrl}/api/v1/get_current_usage`, { redirect: "error", signal: AbortSignal.timeout(15_000), headers: { authorization: `Convex ${input.token}` } });
  const text = await response.text();
  if (!response.ok) throw new Error(`Convex refused to report ${input.deploymentUrl}'s usage: HTTP ${response.status} ${text.slice(0, 300)}`);
  const decoded = await Effect.runPromise(Effect.result(pipe(
    Schema.decodeUnknownEffect(Schema.fromJsonString(UsageAnswer))(text),
    Effect.mapError((e) => formatIssue(e.issue)),
  )));
  if (Result.isFailure(decoded)) throw new Error(`Convex's usage answer for ${input.deploymentUrl} is not in the shape Jive reads: ${decoded.failure}`);
  return {
    seedStatus: decoded.success.seedStatus,
    metrics: Object.entries(decoded.success.metrics)
      .map(([metric, { unit, usage }]) => ({ metric, unit, currentMonth: usage.current_month }))
      .sort((left, right) => left.metric.localeCompare(right.metric)),
  };
}
