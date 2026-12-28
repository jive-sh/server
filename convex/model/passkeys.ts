import type { Doc, Id } from "../_generated/dataModel";
import type { DatabaseReader } from "../_generated/server";
import { everyDocument } from "./documents";

/** Every passkey of the account. */
export const passkeysOf = (db: DatabaseReader, accountId: Id<"accounts">): Promise<ReadonlyArray<Doc<"passkeys">>> =>
  everyDocument(
    db.query("passkeys").withIndex("by_account", (q) => q.eq("accountId", accountId)),
    "passkeys on this account",
  );
