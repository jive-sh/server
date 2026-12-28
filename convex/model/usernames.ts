import { ConvexError } from "convex/values";
import { Option } from "effect";
import type { Doc } from "../_generated/dataModel";
import type { DatabaseReader, DatabaseWriter } from "../_generated/server";
import { documentOf } from "./documents";

/**
 * What an account is shown as, which its owner sets (Alex, 2026-11-30: "there needs to be a separate username concept with
 * uniqueness across the platform"). The name an account was given at sign-up (`accounts.username`) never changes, and is
 * what it is shown as until it sets one; no rule decides access from either name (`model/platformRole.ts`). A name once
 * set stays its account's, so a name people know is never somebody else's.
 */

const USERNAME = /^[a-z0-9][a-z0-9-]{1,30}[a-z0-9]$/;
const RULE = "A username is 3 to 32 letters, digits and hyphens, and starts and ends with a letter or digit.";
const TAKEN = "That username is taken.";
/** Names are never given back, so this is what keeps one account from collecting them. */
const MOST_NAMES = 10;
const ENOUGH = "An account keeps every username it had, and holds ten at most. Choose one it had before.";

export const usernameOf = (account: Doc<"accounts">): string => Option.getOrElse(Option.fromUndefinedOr(account.chosenUsername), () => account.username);

/** The account that has or had this name, lower case; none when nobody did. */
async function holderOf(db: DatabaseReader, name: string): Promise<Option.Option<Doc<"accounts">>> {
  const maybeGiven = Option.fromNullOr(
    await db
      .query("accounts")
      .withIndex("by_username", (q) => q.eq("username", name))
      .first(),
  );
  if (Option.isSome(maybeGiven)) return maybeGiven;
  const maybeHeld = Option.fromNullOr(
    await db
      .query("usernames")
      .withIndex("by_name", (q) => q.eq("name", name))
      .unique(),
  );
  return await documentOf(
    db,
    Option.map(maybeHeld, ({ accountId }) => accountId),
  );
}

/** The account shown as exactly this name now, lower case; none for a name only held before. */
export const accountShowing = async (db: DatabaseReader, name: string): Promise<Option.Option<Doc<"accounts">>> =>
  Option.filter(await holderOf(db, name), (holder) => usernameOf(holder) === name);

/** Whether any account has or had this name, at sign-up or since. */
export const isUsernameTaken = async (db: DatabaseReader, name: string): Promise<boolean> => Option.isSome(await holderOf(db, name));

/** Sets the account's username, and returns it as stored. */
export async function setUsername(db: DatabaseWriter, input: { readonly account: Doc<"accounts">; readonly typed: string }): Promise<string> {
  const { account } = input;
  const name = input.typed.toLowerCase();
  if (!USERNAME.test(name)) throw new ConvexError(RULE);
  const maybeHolder = await holderOf(db, name);
  if (Option.exists(maybeHolder, (holder) => holder._id !== account._id)) throw new ConvexError(TAKEN);
  if (Option.isNone(maybeHolder)) {
    const names = await db
      .query("usernames")
      .withIndex("by_account", (q) => q.eq("accountId", account._id))
      .take(MOST_NAMES);
    if (names.length >= MOST_NAMES) throw new ConvexError(ENOUGH);
    await db.insert("usernames", { name, accountId: account._id });
  }
  await db.patch(account._id, { chosenUsername: name });
  return name;
}
