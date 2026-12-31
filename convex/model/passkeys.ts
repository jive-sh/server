import type { Doc, Id } from "../_generated/dataModel";
import type { DatabaseReader } from "../_generated/server";
import { everyDocument } from "./documents";

/** Maximum number of public passkeys synced per account, matching `MAX_ACCOUNT_PASSKEYS` in `jive-abstract-organization`. */
export const MAX_SYNCED_PASSKEYS_PER_ACCOUNT = 64;

/** Public passkey credential metadata synced to organizations for local WebAuthn verification. */
export interface SyncedPasskey {
  readonly credentialId: string;
  readonly publicKey: string;
}

/** Every passkey of the account. */
export const passkeysOf = (db: DatabaseReader, accountId: Id<"accounts">): Promise<ReadonlyArray<Doc<"passkeys">>> =>
  everyDocument(
    db.query("passkeys").withIndex("by_account", (q) => q.eq("accountId", accountId)),
    "passkeys on this account",
  );

/** Bounded public passkeys (`credentialId` and base64url CBOR `COSE_Key` `publicKey`) for session sync pushes. */
export const syncedPasskeysOf = async (db: DatabaseReader, accountId: Id<"accounts">): Promise<Array<SyncedPasskey>> => {
  const rows = await db
    .query("passkeys")
    .withIndex("by_account", (q) => q.eq("accountId", accountId))
    .take(MAX_SYNCED_PASSKEYS_PER_ACCOUNT);
  return rows.filter((row) => row.credentialId.length > 0 && row.publicKey.length > 0).map(({ credentialId, publicKey }) => ({ credentialId, publicKey }));
};
