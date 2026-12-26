import type { Doc, Id, TableNames } from "../../convex/_generated/dataModel";
import { fromBase64Url } from "../../convex/model/tokens";
import { componentsGeneric, mutationGeneric, type FunctionReference, type WithoutSystemFields } from "convex/server";
import { ConvexError, v } from "convex/values";
import { Array as Arr, Option, Schema } from "effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

/** What a call was refused with, which is what the page or program shows. Fails the test for a call that wasn't refused. */
export async function refusal(call: Promise<unknown>): Promise<string> {
  const answer = await call.then(
    (value) => ({ refused: false, cause: value }),
    (cause: unknown) => ({ refused: true, cause }),
  );
  if (answer.refused && answer.cause instanceof ConvexError) return String(answer.cause.data);
  throw new Error(
    answer.refused ? `the call failed, and wasn't refused: ${String(answer.cause)}` : `the call wasn't refused, and answered ${JSON.stringify(answer.cause)}`,
  );
}

/** A module that writes a component's rows, for a test to add to it as `fixture.ts` and call through `insertInto`. */
export const rowWriter = () =>
  Promise.resolve({
    insert: mutationGeneric({
      args: { table: v.string(), row: v.record(v.string(), v.any()) },
      handler: (ctx, { table, row }) => ctx.db.insert(table, fieldsOf(row)),
    }),
  });
/** `insert` of the `rowWriter` a test added to a component. Answers the new row's id. */
export const insertInto = (component: string): FunctionReference<"mutation", "internal", { table: string; row: object }, string> =>
  componentFunction(component, "fixture", "insert");

/** A function a test adds to a component, or one the generated components leave out. */
export function componentFunction(component: string, module: string, name: string) {
  const inside = <A>(maybeRefs: Option.Option<Readonly<Record<string, A>>>, key: string) => Option.flatMapNullishOr(maybeRefs, (refs) => refs[key]);
  return Option.getOrThrow(inside(inside(inside(Option.some(componentsGeneric()), component), module), name));
}

/** Sets a variable of this process, or removes it for none. */
export const setVariable = (name: string, maybeValue: Option.Option<string>): void => {
  if (Option.isSome(maybeValue)) process.env[name] = maybeValue.value;
  else delete process.env[name];
};

/** Reads variables, and answers what puts them back as they were. */
export function rememberVariables(names: ReadonlyArray<string>): () => void {
  const before = names.map((name) => ({ name, maybeValue: Option.fromUndefinedOr(process.env[name]) }));
  return () => {
    for (const { name, maybeValue } of before) setVariable(name, maybeValue);
  };
}

/** A table's row as it is written, for a test that names some of its fields: `Pick<Row<"sessions">, Field>`. */
export type Row<Table extends TableNames> = WithoutSystemFields<Doc<Table>>;

/** One of a list, by its place. Fails the test when the list is shorter. */
export const nthOf = <A>(list: ReadonlyArray<A>, index: number): A =>
  Option.getOrThrowWith(Arr.get(list, index), () => new Error(`there is no item ${index} in a list of ${list.length}`));

export const firstOf = <A>(list: ReadonlyArray<A>): A => nthOf(list, 0);
export const lastOf = <A>(list: ReadonlyArray<A>): A => nthOf(list, list.length - 1);

/** What a text's groups matched, for a pattern whose groups always match, or none for a text that doesn't. */
export const matched = (text: string, pattern: RegExp): Option.Option<ReadonlyArray<string>> =>
  Option.map(Option.fromNullOr(text.match(pattern)), ([, ...groups]) => groups);

/** A JSON object's fields, for a test that reads some of them. Fails the test for anything else. */
export const fieldsOf = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Unknown));

/** What a command printed as a JSON text, such as an id. */
export const printedText = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.String));

/** The header and the claims of a signed token, unchecked. */
export function tokenParts(token: string) {
  const parts = token.split(".");
  const read = (index: number) => printedFields(new TextDecoder().decode(fromBase64Url(nthOf(parts, index))));
  return { header: read(0), claims: read(1) };
}

/** The keys a server publishes for its tokens. */
export const publishedKeys = Schema.decodeUnknownSync(Schema.Struct({ keys: Schema.Array(Schema.Record(Schema.String, Schema.Unknown)) }));

/** A role to set, or none to remove the member, as `organizationMemberships:set` takes it. */
export const encodeRole = Schema.encodeSync(Schema.Struct({ role: Schema.OptionFromNullOr(Schema.Literals(["owner", "member"])) }));

/** What a command printed as JSON, whatever it is. */
export const printedJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

/** What a command printed as a JSON object, and as a list of them. */
export const printedFields = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)));
export const printedRows = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(Schema.Record(Schema.String, Schema.Unknown))));

/** An id of a table from the text it is stored as, for a row that need not exist. */
export const idOf = <Table extends TableNames>(_table: Table, id: string): Id<Table> =>
  Schema.decodeUnknownSync(Schema.declare((value: unknown): value is Id<Table> => typeof value === "string"))(id);

/** Fields that are null where there is no value, as the server's answers have them. */
export const withNulls = Schema.encodeSync(Schema.Record(Schema.String, Schema.OptionFromNullOr(Schema.Unknown)));

/** What a list is asked for first: its cursor is null. */
export const firstPageOf = (numItems: number) => encodePage({ cursor: Option.none(), numItems });
const encodePage = Schema.encodeSync(Schema.Struct({ cursor: Schema.OptionFromNullOr(Schema.String), numItems: Schema.Number }));

/** An answer without a body. */
export const emptyResponse = (status: number): Response => HttpServerResponse.toWeb(HttpServerResponse.empty({ status }));

const real = globalThis.fetch;

/** Puts a stand-in for the network in place, instead of any other. Answers what puts the network back. */
export function answerRequests(answer: (request: Request) => Promise<Response> | Response): () => void {
  const fake = async (...asked: ConstructorParameters<typeof Request>) => await answer(new Request(...asked));
  globalThis.fetch = Object.assign(fake, { preconnect: real.preconnect });
  return () => {
    globalThis.fetch = real;
  };
}

/** What a call answered, or none for null. */
export const maybe = async <A>(answer: Promise<A>): Promise<Option.Option<NonNullable<A>>> => Option.fromNullishOr(await answer);

/** What a call answered. Fails the test when it answered null. */
export const present = async <A>(answer: Promise<A>): Promise<NonNullable<A>> =>
  Option.getOrThrowWith(await maybe(answer), () => new Error("the call answered nothing"));
