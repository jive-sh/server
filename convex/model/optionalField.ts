import { Option, Record } from "effect";

/**
 * A field a document or an answer leaves out when there is no value, to spread into the object: `{ [key]: value }`, or no
 * field. Convex would store or send an Option itself as an object.
 */
export const optionalField = <Key extends string, Value>(key: Key, maybeValue: Option.Option<Value>) =>
  Option.match(maybeValue, { onNone: () => ({}), onSome: (value) => Record.singleton(key, value) });
