import { Array as Arr, Data, Effect, Option, Order, Result, Schema, pipe } from "effect";

/**
 * A Convex project's storage, read from the usage endpoint Convex's own dashboard uses
 * (`GET https://api.convex.dev/api/dashboard/teams/<team>/usage/query`). The endpoint is undocumented: its queries,
 * their ids and their row shapes are read from the dashboard's public source, get-convex/convex-backend
 * `npm-packages/dashboard/src/hooks/usageMetrics.ts` (`databaseStorageByProjectAndClass`, `fileStorageByProject`,
 * `searchStorageByProject`) and `npm-packages/dashboard/src/api/usage.ts`. Each query answers one row per project and
 * UTC day, every cell a string, sizes in bytes. Anything else in an answer fails the read, so a figure is shown only
 * when it was decoded exactly. The token is never put in an error, a log or a record.
 */

export const CONVEX_DASHBOARD_API_URL = "https://api.convex.dev/api/dashboard";
const REQUEST_TIMEOUT_MS = 10_000;
/** Complete UTC days read back from yesterday: Convex fills a day's figures after it ends. */
const DAYS_READ = 7;
const DAY_MS = 24 * 60 * 60 * 1000;

export type StorageKind = "database" | "file" | "search";

/** Bytes a project held on one UTC day, given as that day's first instant. */
export interface StorageFigure {
  readonly bytes: number;
  readonly measuredOn: number;
}

/** A figure for each kind Convex answered a day for; none for a kind with no day in the window. */
export type ProjectStorage = Readonly<Record<StorageKind, Option.Option<StorageFigure>>>;

/** Convex answered with an HTTP error status: the token is refused, or the endpoint has moved. */
export class DashboardUsageRefused extends Data.TaggedError("DashboardUsageRefused")<{ readonly status: number }> {
  override get message(): string {
    return `Convex's dashboard usage endpoint refused the request: HTTP ${this.status}`;
  }
}

/** No answer in time, or an answer in a shape Jive doesn't read. `reason` never holds the token or Convex's reply. */
export class DashboardUsageFailed extends Data.TaggedError("DashboardUsageFailed")<{ readonly reason: string }> {
  override get message(): string {
    return `Convex's dashboard usage endpoint gave no storage figure: ${this.reason}`;
  }
}

export type DashboardUsageError = DashboardUsageRefused | DashboardUsageFailed;

const Day = Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/));
const Bytes = Schema.String.check(Schema.isPattern(/^\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/));
const Id = Schema.String.check(Schema.isPattern(/^\d+$/));

/** One row of a storage query: the team and project it is of, its UTC day, and its sizes added together. */
interface StorageRow {
  readonly team: string;
  readonly project: string;
  readonly day: string;
  readonly bytes: number;
}

type RowsDecoder = (rows: unknown) => Result.Result<ReadonlyArray<StorageRow>, unknown>;

const DatabaseRows = Schema.Array(Schema.Tuple([Id, Id, Schema.String, Day, Bytes, Bytes]));
const FileRows = Schema.Array(Schema.Tuple([Id, Id, Day, Bytes]));
const SearchRows = Schema.Array(Schema.Tuple([Id, Id, Day, Bytes, Bytes]));

/** `[team, project, deploymentClass, day, documents, indexes]`: a day has a row for each deployment class, added together later. */
function decodeDatabaseRows(rows: unknown): Result.Result<ReadonlyArray<StorageRow>, unknown> {
  const decoded = Schema.decodeUnknownResult(DatabaseRows)(rows);
  return Result.map(decoded, (all) => all.map(([team, project, , day, docs, index]) => ({ team, project, day, bytes: Number(docs) + Number(index) })));
}

/** `[team, project, day, files]`. */
function decodeFileRows(rows: unknown): Result.Result<ReadonlyArray<StorageRow>, unknown> {
  const decoded = Schema.decodeUnknownResult(FileRows)(rows);
  return Result.map(decoded, (tuples) => tuples.map(([team, project, day, files]) => ({ team, project, day, bytes: Number(files) })));
}

/** `[team, project, day, text, vectors]`. */
function decodeSearchRows(rows: unknown): Result.Result<ReadonlyArray<StorageRow>, unknown> {
  const decoded = Schema.decodeUnknownResult(SearchRows)(rows);
  return Result.map(decoded, (tuples) => tuples.map(([team, project, day, text, vectors]) => ({ team, project, day, bytes: Number(text) + Number(vectors) })));
}

/** Each storage query, its id in Convex's dashboard source, and how its rows are read. */
const STORAGE_QUERIES: ReadonlyArray<{ readonly kind: StorageKind; readonly queryId: string; readonly decodeRows: RowsDecoder }> = [
  { kind: "database", queryId: "489b0f87-6b3a-4dfe-a327-f2965b5c2977", decodeRows: decodeDatabaseRows },
  { kind: "file", queryId: "72add9df-4ef2-47fe-9942-194dfbb72088", decodeRows: decodeFileRows },
  { kind: "search", queryId: "87f2b0b2-024c-4c2a-bf81-8a3c0cab1b82", decodeRows: decodeSearchRows },
];

/** What Convex's dashboard sends with every request to this API. */
const DASHBOARD_HEADERS = (token: string) => ({ authorization: `Bearer ${token}`, "convex-client": "dashboard-0.0.0", origin: "https://dashboard.convex.dev" });
const isTimeout = (cause: unknown): boolean => cause instanceof Error && cause.name === "TimeoutError";

const dayOf = (at: number): string => new Date(at).toISOString().slice(0, 10);

/** The complete UTC days read: the `DAYS_READ` days up to and including yesterday. */
export const storageWindow = (now: number): { readonly from: string; readonly to: string } => {
  const date = new Date(now);
  const today = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
  return { from: dayOf(today - DAYS_READ * DAY_MS), to: dayOf(today - DAY_MS) };
};

function askDashboard(input: { readonly url: string; readonly token: string }): Effect.Effect<string, DashboardUsageError> {
  return Effect.gen(function* () {
    const response = yield* Effect.tryPromise({
      try: () => fetch(input.url, { redirect: "error", signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS), headers: DASHBOARD_HEADERS(input.token) }),
      // The fetch error's own message is not repeated: it may quote the request.
      catch: (cause) => new DashboardUsageFailed({ reason: isTimeout(cause) ? "no answer in time" : "unreachable" }),
    });
    const text = yield* Effect.tryPromise({ try: () => response.text(), catch: () => new DashboardUsageFailed({ reason: "the answer was cut off" }) });
    if (!response.ok) return yield* Effect.fail(new DashboardUsageRefused({ status: response.status }));
    return text;
  });
}

/**
 * The project's storage on the latest complete day Convex answered for, by kind, with Jive's team access token. Stops at
 * the first refusal. Rows of another team or project, days outside the window asked for, and any cell that isn't a
 * whole id, a day or a size fail the read. An empty file or search answer is 0 on the database's latest day, when it has one.
 */
export const readProjectStorage = (input: {
  readonly apiUrl: string;
  readonly team: number;
  readonly project: number;
  readonly token: string;
  readonly now: number;
}): Effect.Effect<ProjectStorage, DashboardUsageError> =>
  Effect.gen(function* () {
    const { from, to } = storageWindow(input.now);
    const storage: Record<StorageKind, Option.Option<StorageFigure>> = { database: Option.none(), file: Option.none(), search: Option.none() };
    for (const { kind, queryId, decodeRows } of STORAGE_QUERIES) {
      const query = new URLSearchParams({ queryId, projectId: String(input.project), from, to });
      const text = yield* askDashboard({ url: `${input.apiUrl}/teams/${input.team}/usage/query?${query}`, token: input.token });
      const parsed = Schema.decodeUnknownResult(Schema.fromJsonString(Schema.Unknown))(text);
      const failed = (problem: string) => Effect.fail(new DashboardUsageFailed({ reason: `the ${kind} storage answer ${problem}` }));
      if (Result.isFailure(parsed)) return yield* failed("is not JSON");
      const decoded = decodeRows(parsed.success);
      if (Result.isFailure(decoded)) return yield* failed("is not in the shape Jive reads");
      const rows = decoded.success;
      const isAsked = ({ team, project, day }: StorageRow) => team === String(input.team) && project === String(input.project) && day >= from && day <= to;
      if (!rows.every(isAsked)) return yield* failed("has a row outside the project and days asked for");
      const days = rows.map(({ day }) => day);
      // An empty answer has no day of its own: see the end of the read.
      if (Arr.isReadonlyArrayNonEmpty(days)) {
        const latest = pipe(days, Arr.max(Order.String));
        storage[kind] = Option.some({
          bytes: rows.filter(({ day }) => day === latest).reduce((sum, { bytes }) => sum + bytes, 0),
          measuredOn: Date.parse(`${latest}T00:00:00Z`),
        });
      }
    }
    // Convex sends no row for a kind a project holds none of (a project with no files or search indexes), never a zero. So
    // once the database answered a day, an empty file or search answer is 0 on that day. With no database day, it stays unknown.
    const maybeZero = Option.map(storage.database, ({ measuredOn }) => ({ bytes: 0, measuredOn }));
    const orZero = (maybeFigure: Option.Option<StorageFigure>) => Option.orElse(maybeFigure, () => maybeZero);
    return { database: storage.database, file: orZero(storage.file), search: orZero(storage.search) };
  });
