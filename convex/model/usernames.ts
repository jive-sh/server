import { ConvexError } from "convex/values";
import { Option } from "effect";
import type { Doc } from "../_generated/dataModel";
import type { DatabaseReader, DatabaseWriter } from "../_generated/server";
import { documentOf, everyDocument } from "./documents";

/**
 * What an account is shown as, which its owner sets (Alex, 2026-11-30: "there needs to be a separate username concept with
 * uniqueness across the platform"; Dec 9 decision: each account holds one unique display username and switching releases
 * the previous name immediately for reuse). The name an account was given at sign-up (`accounts.username`) is what it is
 * shown as until it sets one; no rule decides access from either name (`model/platformRole.ts`).
 */

const USERNAME = /^[a-z0-9][a-z0-9-]{1,30}[a-z0-9]$/;
const RULE = "A username is 3 to 32 letters, digits and hyphens, and starts and ends with a letter or digit.";
const TAKEN = "That username is taken.";

export const usernameOf = (account: Doc<"accounts">): string => Option.getOrElse(Option.fromUndefinedOr(account.chosenUsername), () => account.username);

/** The account currently shown as `rawName` (ignoring case) and every `usernames` row naming it, active or stale. */
async function lookupActiveHolder(
  db: DatabaseReader,
  rawName: string,
): Promise<{ readonly maybeHolder: Option.Option<Doc<"accounts">>; readonly nameClaims: ReadonlyArray<Doc<"usernames">> }> {
  const name = rawName.toLowerCase();
  const nameClaims = await everyDocument(
    db.query("usernames").withIndex("by_name", (q) => q.eq("name", name)),
    "username claims",
  );
  for (const claim of nameClaims) {
    const maybeHolder = await documentOf(db, Option.some(claim.accountId));
    if (Option.exists(maybeHolder, (holder) => usernameOf(holder) === name)) return { maybeHolder, nameClaims };
  }
  const given = await everyDocument(
    db.query("accounts").withIndex("by_username", (q) => q.eq("username", name)),
    "accounts with that sign-up username",
  );
  for (const account of given) {
    if (usernameOf(account) === name) return { maybeHolder: Option.some(account), nameClaims };
  }
  return { maybeHolder: Option.none(), nameClaims };
}

/** The account shown as exactly this name now, ignoring case; none when nobody currently displays it. */
export const accountShowing = async (db: DatabaseReader, name: string): Promise<Option.Option<Doc<"accounts">>> =>
  (await lookupActiveHolder(db, name)).maybeHolder;

/** Whether any account currently displays this name, ignoring case. */
export const isUsernameTaken = async (db: DatabaseReader, name: string): Promise<boolean> => Option.isSome((await lookupActiveHolder(db, name)).maybeHolder);

/** Sets the account's active display username, releasing any previous display username immediately, and returns it as stored. */
export async function setUsername(db: DatabaseWriter, input: { readonly account: Doc<"accounts">; readonly typed: string }): Promise<string> {
  const { account } = input;
  const name = input.typed.toLowerCase();
  if (!USERNAME.test(name)) throw new ConvexError(RULE);
  const { maybeHolder, nameClaims } = await lookupActiveHolder(db, name);
  if (Option.exists(maybeHolder, (holder) => holder._id !== account._id)) throw new ConvexError(TAKEN);

  // Release all previous username rows for this account (including any pre-deploy historical rows), keeping at most one active row for `name`.
  const ownClaims = await everyDocument(
    db.query("usernames").withIndex("by_account", (q) => q.eq("accountId", account._id)),
    "usernames on this account",
  );
  let hasActiveClaim = false;
  for (const claim of ownClaims) {
    if (claim.name === name && !hasActiveClaim) {
      hasActiveClaim = true;
      continue;
    }
    await db.delete(claim._id);
  }

  // Remove any stale historical rows left by other accounts that no longer display `name`.
  for (const claim of nameClaims) {
    if (claim.accountId !== account._id) await db.delete(claim._id);
  }

  if (!hasActiveClaim) await db.insert("usernames", { name, accountId: account._id });
  if (!Option.contains(Option.fromUndefinedOr(account.chosenUsername), name)) await db.patch(account._id, { chosenUsername: name });
  return name;
}
