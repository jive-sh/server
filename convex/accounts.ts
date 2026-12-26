import { ConvexError, v } from "convex/values";
import { Option, Schema, Struct, pipe } from "effect";
import type { Doc } from "./_generated/dataModel";
import { mutation, query, type DatabaseReader, type DatabaseWriter } from "./_generated/server";
import { accountPreferenceFields, accountPreferences } from "./model/accountPreferences";
import { signedInAccount } from "./model/organizationOwner";
import { optionalField } from "./model/optionalField";
import { accountOf, extendedSession, liveSession, notSignedIn } from "./model/sessions";
import { setUsername as storeUsername, usernameOf } from "./model/usernames";

/** The account of the live session a token opens. Reading it leaves the session's end alone. */
const readingAccount = async (db: DatabaseReader, sessionToken: string): Promise<Doc<"accounts">> =>
  Option.getOrThrowWith(await signedInAccount(db, sessionToken), notSignedIn);

/** The account of the live session a token opens, for a call that changes it, which extends the session. */
const changingAccount = async (db: DatabaseWriter, sessionToken: string): Promise<Doc<"accounts">> =>
  Option.getOrThrowWith(await accountOf(db, await extendedSession(db, sessionToken)), notSignedIn);

/**
 * The signed-in person's account and passkeys, and when the presented session ends unless it is used before then
 * (`sessionExpiresAt`: each use moves it, so a copy a client kept from sign-in goes stale); null when the session
 * token opens no live session. A query, so asking does not extend the session.
 */
export const me = query({
  args: { sessionToken: v.string() },
  returns: v.union(
    v.null(),
    v.object({
      username: v.string(),
      createdAt: v.number(),
      sessionExpiresAt: v.number(),
      passkeys: v.array(v.object({ credentialId: v.string(), createdAt: v.number() })),
    }),
  ),
  handler: async (ctx, { sessionToken }) => {
    const maybeSession = await liveSession(ctx.db, sessionToken);
    const maybeAccount = await accountOf(ctx.db, maybeSession);
    if (Option.isNone(maybeSession) || Option.isNone(maybeAccount)) return;
    const account = maybeAccount.value;
    const passkeys = await ctx.db
      .query("passkeys")
      .withIndex("by_account", (q) => q.eq("accountId", account._id))
      .collect();
    return {
      username: usernameOf(account),
      createdAt: account.createdAt,
      sessionExpiresAt: maybeSession.value.expiresAt,
      passkeys: passkeys.map((passkey) => ({ credentialId: passkey.credentialId, createdAt: passkey.createdAt })),
    };
  },
});

/** Sets what the account is shown as. Nobody else can have the name, then or after the account changes it again. */
export const setUsername = mutation({
  args: { sessionToken: v.string(), username: v.string() },
  returns: v.object({ username: v.string() }),
  handler: async (ctx, { sessionToken, username }) => {
    const account = await changingAccount(ctx.db, sessionToken);
    return { username: await storeUsername(ctx.db, { account, typed: username }) };
  },
});

const gitIdentityValue = v.object({
  gitUsername: v.union(v.string(), v.null()),
  gitEmail: v.union(v.string(), v.null()),
});

/** Clients read a field the account hasn't set as null. */
const encodeGitIdentity = Schema.encodeSync(
  Schema.Struct({ gitUsername: Schema.OptionFromNullOr(Schema.String), gitEmail: Schema.OptionFromNullOr(Schema.String) }),
);

/** The Git commit identity of the account this session opens. A read leaves the session expiry alone. */
export const gitIdentity = query({
  args: { sessionToken: v.string() },
  returns: gitIdentityValue,
  handler: async (ctx, { sessionToken }) => {
    const account = await readingAccount(ctx.db, sessionToken);
    return encodeGitIdentity({ gitUsername: Option.fromUndefinedOr(account.gitUsername), gitEmail: Option.fromUndefinedOr(account.gitEmail) });
  },
});

const UNSAFE_GIT_IDENTITY = /[<>\p{Cc}\u2028\u2029]/u;
const EMAIL_ADDRESS =
  /^[a-z0-9!#$%&'*+/=?^_{|}~-]+(?:\.[a-z0-9!#$%&'*+/=?^_{|}~-]+)*@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;

/** A typed field, trimmed and checked; none for a blank one, which clears it. */
function checkedGitField(typed: string, label: string, maxLength: number): Option.Option<string> {
  if (UNSAFE_GIT_IDENTITY.test(typed)) {
    throw new ConvexError(label + " cannot contain angle brackets, control characters or line breaks.");
  }
  const value = typed.trim();
  if (value.length > maxLength) throw new ConvexError(label + " must be at most " + maxLength + " characters.");
  return value === "" ? Option.none() : Option.some(value);
}

/** What a caller asked of a field: nothing when they left it out, to clear it with null, or to set it as typed. */
const FieldChange = Schema.OptionFromOptionalKey(Schema.OptionFromNullOr(Schema.String));
const decodeGitIdentityChange = Schema.decodeUnknownSync(Schema.Struct({ gitUsername: FieldChange, gitEmail: FieldChange }));

/** Updates the account's private Git commit identity. Omit a field to leave it alone. */
export const setGitIdentity = mutation({
  args: {
    sessionToken: v.string(),
    gitUsername: v.optional(v.union(v.string(), v.null())),
    gitEmail: v.optional(v.union(v.string(), v.null())),
  },
  returns: gitIdentityValue,
  handler: async (ctx, { sessionToken, ...fields }) => {
    const account = await changingAccount(ctx.db, sessionToken);
    const change = decodeGitIdentityChange(fields);
    const maybeName = Option.match(change.gitUsername, {
      onNone: () => Option.fromUndefinedOr(account.gitUsername),
      onSome: Option.flatMap((typed) => checkedGitField(typed, "Git username", 128)),
    });
    const maybeEmail = Option.match(change.gitEmail, {
      onNone: () => Option.fromUndefinedOr(account.gitEmail),
      onSome: Option.flatMap((typed) => checkedGitField(typed, "Git email", 254)),
    });
    if (Option.exists(maybeEmail, (email) => !EMAIL_ADDRESS.test(email) || email.indexOf("@") > 64)) {
      throw new ConvexError("Enter a valid Git email address.");
    }
    await ctx.db.replace(account._id, {
      ...Struct.omit(account, ["gitUsername", "gitEmail"]),
      ...optionalField("gitUsername", maybeName),
      ...optionalField("gitEmail", maybeEmail),
    });
    return encodeGitIdentity({ gitUsername: maybeName, gitEmail: maybeEmail });
  },
});

/** The account's chosen preferences. Unset fields are left for the client to default. */
export const preferences = query({
  args: { sessionToken: v.string() },
  returns: accountPreferences,
  handler: async (ctx, { sessionToken }) => {
    const account = await readingAccount(ctx.db, sessionToken);
    return pipe(
      Option.fromUndefinedOr(account.preferences),
      Option.getOrElse(() => ({})),
    );
  },
});

/** Update the supplied fields together and keep the choices already stored for omitted fields. */
export const setPreferences = mutation({
  args: { sessionToken: v.string(), ...accountPreferenceFields },
  returns: accountPreferences,
  handler: async (ctx, { sessionToken, ...changes }) => {
    const account = await changingAccount(ctx.db, sessionToken);
    const stored = pipe(
      Option.fromUndefinedOr(account.preferences),
      Option.getOrElse(() => ({})),
    );
    const preferences = { ...stored, ...changes };
    await ctx.db.patch(account._id, { preferences });
    return preferences;
  },
});
