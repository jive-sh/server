import { Array as Arr, Data, Effect, Option, Schema, SchemaIssue, pipe } from "effect";
import { USAGE_LIMIT_WINDOW, type BillingTierDefinition, type UsageLimitKey } from "./billingTiers";

/**
 * Direct integration with Convex's Deployment Usage Limits API:
 * - `GET  {deployment-url}/api/v1/list_usage_limits`
 * - `POST {deployment-url}/api/v1/create_usage_limit`
 * - `POST {deployment-url}/api/v1/update_usage_limit/{id}`
 * - `POST {deployment-url}/api/v1/delete_usage_limit/{id}`
 *
 * Authenticated with `Authorization: Convex <token>` (Jive's team access token, `CONVEX_TEAM_ACCESS_TOKEN`).
 * Tokens are never included in errors or logs.
 */

const REQUEST_TIMEOUT_MS = 15_000;
const formatIssue = SchemaIssue.makeFormatterDefault();

export const CONVEX_USAGE_LIMIT_METRICS = [
  "functionCalls",
  "databaseIoGb",
  "dataEgressGb",
  "searchQueryGb",
  "queryMutationComputeGbHours",
  "actionComputeConvexGbHours",
  "actionComputeNodeJsGbHours",
  "actionComputeCpuGbHours",
  "aiGatewayCostDollars",
] as const;

export type ConvexUsageLimitMetric = (typeof CONVEX_USAGE_LIMIT_METRICS)[number];

/** Maps each Jive tier metric key to its exact Convex Deployment API metric enum name. */
export const CONVEX_METRIC_BY_KEY: Readonly<Record<UsageLimitKey, ConvexUsageLimitMetric>> = {
  "database-io": "databaseIoGb",
  "function-calls": "functionCalls",
  "data-egress": "dataEgressGb",
  "query-mutation-compute": "queryMutationComputeGbHours",
};

export interface UsageLimitTarget {
  readonly deploymentUrl: string;
  readonly token: string;
}

export interface UsageLimitConfigInput {
  readonly metric: ConvexUsageLimitMetric;
  readonly window: "day" | "month";
  readonly limitType: "warning" | "disable";
  readonly limit: number;
  readonly enabled: boolean;
}

const ConvexUsageLimitSchema = Schema.Struct({
  id: Schema.String,
  metric: Schema.Literals(CONVEX_USAGE_LIMIT_METRICS),
  window: Schema.Literals(["day", "month"]),
  limitType: Schema.Literals(["warning", "disable"]),
  limit: Schema.Number,
  enabled: Schema.Boolean,
});
export type ConvexUsageLimit = typeof ConvexUsageLimitSchema.Type;

const ListUsageLimitsResponse = Schema.Struct({
  usageLimits: Schema.Array(ConvexUsageLimitSchema),
});

const SingleUsageLimitResponse = Schema.Struct({
  usageLimit: ConvexUsageLimitSchema,
});

export class UsageLimitsNetworkError extends Data.TaggedError("UsageLimitsNetworkError")<{
  readonly operation: string;
  readonly deploymentUrl: string;
  readonly detail: string;
}> {
  override get message(): string {
    return `Could not reach Convex usage limits API (${this.operation}) for ${this.deploymentUrl}: ${this.detail}`;
  }
}

export class UsageLimitsHttpError extends Data.TaggedError("UsageLimitsHttpError")<{
  readonly operation: string;
  readonly deploymentUrl: string;
  readonly status: number;
  readonly detail: string;
}> {
  override get message(): string {
    return `Convex refused usage limits ${this.operation} for ${this.deploymentUrl}: HTTP ${this.status} ${this.detail}`.trim();
  }
}

export class UsageLimitsDecodeError extends Data.TaggedError("UsageLimitsDecodeError")<{
  readonly operation: string;
  readonly deploymentUrl: string;
  readonly issue: string;
}> {
  override get message(): string {
    return `Convex usage limits ${this.operation} response for ${this.deploymentUrl} did not match the expected schema: ${this.issue}`;
  }
}

export type ConvexUsageLimitsError = UsageLimitsNetworkError | UsageLimitsHttpError | UsageLimitsDecodeError;

function fetchUsageLimitsApi(
  target: UsageLimitTarget,
  input: {
    readonly method: "GET" | "POST";
    readonly path: string;
    readonly operation: string;
    readonly maybeBody: Option.Option<UsageLimitConfigInput>;
  },
): Effect.Effect<string, UsageLimitsNetworkError | UsageLimitsHttpError> {
  return Effect.gen(function* () {
    const response = yield* Effect.tryPromise({
      try: () =>
        fetch(`${target.deploymentUrl}${input.path}`, {
          method: input.method,
          redirect: "error",
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
          headers: {
            authorization: `Convex ${target.token}`,
            ...(Option.isSome(input.maybeBody) ? { "content-type": "application/json" } : {}),
          },
          ...Option.match(input.maybeBody, {
            onNone: () => ({}),
            onSome: (body) => ({ body: JSON.stringify(body) }),
          }),
        }),
      catch: (cause) =>
        new UsageLimitsNetworkError({
          operation: input.operation,
          deploymentUrl: target.deploymentUrl,
          detail: cause instanceof Error ? cause.message : String(cause),
        }),
    });
    const text = yield* Effect.tryPromise({
      try: () => response.text(),
      catch: (cause) =>
        new UsageLimitsNetworkError({
          operation: input.operation,
          deploymentUrl: target.deploymentUrl,
          detail: cause instanceof Error ? cause.message : String(cause),
        }),
    });
    if (!response.ok) {
      return yield* Effect.fail(
        new UsageLimitsHttpError({
          operation: input.operation,
          deploymentUrl: target.deploymentUrl,
          status: response.status,
          detail: text.slice(0, 300),
        }),
      );
    }
    return text;
  });
}

function decodeResponse<A>(
  schema: Schema.Codec<A, unknown>,
  text: string,
  input: { readonly operation: string; readonly deploymentUrl: string },
): Effect.Effect<A, UsageLimitsDecodeError> {
  return pipe(
    Schema.decodeUnknownEffect(Schema.fromJsonString(schema))(text),
    Effect.mapError(
      (error) =>
        new UsageLimitsDecodeError({
          operation: input.operation,
          deploymentUrl: input.deploymentUrl,
          issue: formatIssue(error.issue),
        }),
    ),
  );
}

export const listUsageLimits = (target: UsageLimitTarget): Effect.Effect<ReadonlyArray<ConvexUsageLimit>, ConvexUsageLimitsError> =>
  Effect.gen(function* () {
    const operation = "list_usage_limits";
    const text = yield* fetchUsageLimitsApi(target, {
      method: "GET",
      path: "/api/v1/list_usage_limits",
      operation,
      maybeBody: Option.none(),
    });
    const decoded = yield* decodeResponse(ListUsageLimitsResponse, text, { operation, deploymentUrl: target.deploymentUrl });
    return decoded.usageLimits;
  });

export const createUsageLimit = (target: UsageLimitTarget, body: UsageLimitConfigInput): Effect.Effect<ConvexUsageLimit, ConvexUsageLimitsError> =>
  Effect.gen(function* () {
    const operation = "create_usage_limit";
    const text = yield* fetchUsageLimitsApi(target, {
      method: "POST",
      path: "/api/v1/create_usage_limit",
      operation,
      maybeBody: Option.some(body),
    });
    const decoded = yield* decodeResponse(SingleUsageLimitResponse, text, { operation, deploymentUrl: target.deploymentUrl });
    return decoded.usageLimit;
  });

export const updateUsageLimit = (target: UsageLimitTarget, id: string, body: UsageLimitConfigInput): Effect.Effect<ConvexUsageLimit, ConvexUsageLimitsError> =>
  Effect.gen(function* () {
    const operation = "update_usage_limit";
    const text = yield* fetchUsageLimitsApi(target, {
      method: "POST",
      path: `/api/v1/update_usage_limit/${encodeURIComponent(id)}`,
      operation,
      maybeBody: Option.some(body),
    });
    const decoded = yield* decodeResponse(SingleUsageLimitResponse, text, { operation, deploymentUrl: target.deploymentUrl });
    return decoded.usageLimit;
  });

export const deleteUsageLimit = (target: UsageLimitTarget, id: string): Effect.Effect<void, UsageLimitsNetworkError | UsageLimitsHttpError> =>
  Effect.asVoid(
    fetchUsageLimitsApi(target, {
      method: "POST",
      path: `/api/v1/delete_usage_limit/${encodeURIComponent(id)}`,
      operation: "delete_usage_limit",
      maybeBody: Option.none(),
    }),
  );

/** The monthly warning (80%) and disable (100%) usage limits a billing tier configures in Convex. */
export function desiredUsageLimits(tier: BillingTierDefinition): ReadonlyArray<UsageLimitConfigInput> {
  return tier.limits.flatMap(({ key, warning, disable }) => {
    const metric = CONVEX_METRIC_BY_KEY[key];
    return [
      { metric, window: USAGE_LIMIT_WINDOW, limitType: "warning" as const, limit: warning, enabled: true },
      { metric, window: USAGE_LIMIT_WINDOW, limitType: "disable" as const, limit: disable, enabled: true },
    ];
  });
}

const slotKey = ({ metric, window, limitType }: Pick<UsageLimitConfigInput, "metric" | "window" | "limitType">): string => `${metric}:${window}:${limitType}`;

export interface UsageLimitsSyncResult {
  readonly created: number;
  readonly updated: number;
  readonly deleted: number;
  readonly unchanged: number;
  readonly appliedCount: number;
}

/**
 * Idempotently configures a managed Convex deployment's monthly warning and disable usage limits to match `tier`.
 * Unrelated custom limits (such as daily limits or unmanaged metrics) are preserved.
 */
export const syncDeploymentUsageLimits = (input: {
  readonly deploymentUrl: string;
  readonly token: string;
  readonly tier: BillingTierDefinition;
}): Effect.Effect<UsageLimitsSyncResult, ConvexUsageLimitsError> =>
  Effect.gen(function* () {
    const target: UsageLimitTarget = { deploymentUrl: input.deploymentUrl, token: input.token };
    const desired = desiredUsageLimits(input.tier);
    yield* Effect.log(`Syncing Convex usage limits for ${input.deploymentUrl} to tier "${input.tier.id}" (${desired.length} rules)`);

    const existing = yield* listUsageLimits(target);
    const existingBySlot = new Map<string, Array<ConvexUsageLimit>>();
    for (const rule of existing) {
      const key = slotKey(rule);
      const maybeBucket = Option.fromUndefinedOr(existingBySlot.get(key));
      if (Option.isSome(maybeBucket)) maybeBucket.value.push(rule);
      else existingBySlot.set(key, [rule]);
    }

    let created = 0;
    let updated = 0;
    let deleted = 0;
    let unchanged = 0;

    for (const spec of desired) {
      const matches = Option.getOrElse(Option.fromUndefinedOr(existingBySlot.get(slotKey(spec))), () => []);
      const maybeFirst = Arr.head(matches);
      const duplicates = Arr.drop(matches, 1);
      if (Option.isNone(maybeFirst)) {
        yield* createUsageLimit(target, spec);
        created += 1;
      } else {
        const existingRule = maybeFirst.value;
        if (existingRule.limit === spec.limit && existingRule.enabled === spec.enabled) {
          unchanged += 1;
        } else {
          yield* updateUsageLimit(target, existingRule.id, spec);
          updated += 1;
        }
        for (const duplicate of duplicates) {
          yield* deleteUsageLimit(target, duplicate.id);
          deleted += 1;
        }
      }
    }

    const result: UsageLimitsSyncResult = { created, updated, deleted, unchanged, appliedCount: desired.length };
    yield* Effect.log(
      `Synced Convex usage limits for ${input.deploymentUrl} to tier "${input.tier.id}": created=${created} updated=${updated} deleted=${deleted} unchanged=${unchanged}`,
    );
    return result;
  });
