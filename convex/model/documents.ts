import { Option } from "effect";
import type { Doc, Id, TableNames } from "../_generated/dataModel";
import type { DatabaseReader } from "../_generated/server";

/** The document an id names; none when there is no id, and when its document was deleted. */
export const documentOf = async <Table extends TableNames>(db: DatabaseReader, maybeId: Option.Option<Id<Table>>): Promise<Option.Option<Doc<Table>>> =>
  Option.isNone(maybeId) ? Option.none() : Option.fromNullOr(await db.get(maybeId.value));
