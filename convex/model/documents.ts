import { ConvexError } from "convex/values";
import type { DocumentByInfo, GenericTableInfo, OrderedQuery } from "convex/server";
import { Option } from "effect";
import type { Doc, Id, TableNames } from "../_generated/dataModel";
import type { DatabaseReader } from "../_generated/server";

/** The document an id names; none when there is no id, and when its document was deleted. */
export const documentOf = async <Table extends TableNames>(db: DatabaseReader, maybeId: Option.Option<Id<Table>>): Promise<Option.Option<Doc<Table>>> =>
  Option.isNone(maybeId) ? Option.none() : Option.fromNullOr(await db.get(maybeId.value));

/** The most documents `everyDocument` answers with: a quarter of the 32,000 one Convex transaction may read. */
export const MOST_DOCUMENTS = 8000;

/**
 * Every document of an index range, for code that is wrong when one is missing, such as what ends access or decides it.
 * Refuses a range that holds more than `MOST_DOCUMENTS`, so a list cut short is never taken for the whole one. A mutation
 * that is refused changes nothing. `what` names the documents in the refusal.
 */
export async function everyDocument<Table extends GenericTableInfo>(query: OrderedQuery<Table>, what: string): Promise<Array<DocumentByInfo<Table>>> {
  const documents = await query.take(MOST_DOCUMENTS + 1);
  if (documents.length > MOST_DOCUMENTS) throw new ConvexError(`There are more than ${MOST_DOCUMENTS} ${what}, too many to read at once, so nothing was done.`);
  return documents;
}
