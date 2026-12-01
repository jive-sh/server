import { ConvexError } from "convex/values";
import type { Doc } from "../_generated/dataModel";
import type { DatabaseReader, DatabaseWriter } from "../_generated/server";

/**
 * What an account is shown as, which its owner sets (Alex, 2026-11-30: "there needs to be a separate username concept with
 * uniqueness across the platform"). The name an account was given at sign-up (`accounts.username`) never changes, because
 * the server's own rules name an account by it (`model/organizationOwner.ts`), and is what it is shown as until it sets
 * one. A name once set stays its account's, so a name people know is never somebody else's.
 */

const USERNAME = /^[a-z0-9][a-z0-9-]{1,30}[a-z0-9]$/;
const RULE = "A username is 3 to 32 letters, digits and hyphens, and starts and ends with a letter or digit.";
const TAKEN = "That username is taken.";
/** Names are never given back, so this is what keeps one account from collecting them. */
const MOST_NAMES = 10;
const ENOUGH = "An account keeps every username it had, and holds ten at most. Choose one it had before.";

export const usernameOf = (account: Doc<"accounts">): string => account.chosenUsername ?? account.username;

/** The account that has or had this name, lower case; null when nobody did. */
async function holderOf(db: DatabaseReader, name: string): Promise<Doc<"accounts"> | null> {
  const given = await db.query("accounts").withIndex("by_username", (q) => q.eq("username", name)).first();
  if (given !== null) return given;
  const held = await db.query("usernames").withIndex("by_name", (q) => q.eq("name", name)).unique();
  return held === null ? null : await db.get(held.accountId);
}

/** The account shown as exactly this name now, lower case; null for a name only held before. */
export async function accountShownAs(db: DatabaseReader, name: string): Promise<Doc<"accounts"> | null> {
  const holder = await holderOf(db, name);
  return holder !== null && usernameOf(holder) === name ? holder : null;
}

/** Whether any account has or had this name, at sign-up or since. */
export async function isUsernameTaken(db: DatabaseReader, name: string): Promise<boolean> {
  return await holderOf(db, name) !== null;
}

/** Sets the account's username, and returns it as stored. */
export async function setUsername(db: DatabaseWriter, input: { readonly account: Doc<"accounts">; readonly typed: string }): Promise<string> {
  const { account } = input;
  const name = input.typed.toLowerCase();
  if (!USERNAME.test(name)) throw new ConvexError(RULE);
  const holder = await holderOf(db, name);
  if (holder !== null && holder._id !== account._id) throw new ConvexError(TAKEN);
  if (holder === null) {
    const names = await db.query("usernames").withIndex("by_account", (q) => q.eq("accountId", account._id)).collect();
    if (names.length >= MOST_NAMES) throw new ConvexError(ENOUGH);
    await db.insert("usernames", { name, accountId: account._id });
  }
  await db.patch(account._id, { chosenUsername: name });
  return name;
}
