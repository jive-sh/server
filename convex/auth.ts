import type { WithoutSystemFields } from "convex/server";
import { ConvexError, v, type Infer } from "convex/values";
import { Option, Struct } from "effect";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { action, internalMutation, internalQuery, type DatabaseReader, type MutationCtx } from "./_generated/server";
import { allowedOrigins } from "./model/androidApps";
import { relyingParty, run } from "./model/ceremony";
import { typedNickname } from "./model/machines";
import { usernameFor } from "./model/naming";
import { isUsernameTaken, usernameOf } from "./model/usernames";
import { recordEvent } from "./model/deviceEvents";
import { insertDevice } from "./model/linkedDevices";
import { optionalField } from "./model/optionalField";
import { passkeysOf } from "./model/passkeys";
import type { SealedValue } from "./model/sealing";
import { accountOf, extendedSession, insertAccountSession, liveSession, permissionToAddPasskey, sealOrgMasterForSession } from "./model/sessions";
import { enqueueAccountPasskeysSync, enqueueAccountSessionUpsert, syncCtxOf } from "./model/sessionSync";
import { approveSignInRequest } from "./model/signInRequests";
import { UPDATE_FOR_SESSIONS } from "./model/sessionAdmins";
import { challengePurpose } from "./schema";
import { SESSION_TOKEN_PREFIX, mintSecret, sha256Hex } from "./model/tokens";
import { authenticationOptions, claimedCredentialId, registrationOptions as creationOptions, verifyAuthentication, verifyRegistration } from "./model/webAuthn";

/**
 * Passkey registration and sign-in for people, relying party `jive.sh`. Each ceremony is two calls: options,
 * then the browser's response, which opens a session and returns its token once. Either may also approve a
 * program's sign-in request (`signInRequestId`), so the program claims a session of its own from the same
 * passkey touch (`signInRequests.ts`).
 *
 * Ceremonies are verified in actions, since they need Web Crypto and randomness; everything they record is
 * written by one internal mutation, so a session never exists without the account and passkey behind it.
 */

/** How long a challenge can be answered: far longer than a ceremony takes, too short to be worth capturing. */
const CHALLENGE_MS = 5 * 60 * 1000;
/** How long a sign-up that was sent is remembered: far longer than a client waits for its answer before sending it again. */
const SENT_SIGN_UP_MS = 60 * 60 * 1000;

const sessionOpened = v.object({
  sessionToken: v.string(),
  expiresAt: v.number(),
  username: v.string(),
  /** Validated return address on a registered service's origin when this ceremony approved a service sign-in request. */
  returnUrl: v.optional(v.string()),
});
const promptExpired = () => new ConvexError("This passkey prompt expired. Try again.");
const signUpAlreadySent = () =>
  new ConvexError("This sign-up was already sent. Sign in with the passkey you just made. If that opens no account, create one again.");
const notRegistered = () => new ConvexError("That passkey is not registered with Jive.");
const sessionEnded = () => new ConvexError("Sign in again: this session has expired or was signed out.");
const addingTakesAPasskey = () =>
  new ConvexError("Adding a passkey takes one this account already has. On a computer that has one, show a new code with Add a phone, and scan it.");

/** The program's request a ceremony approves as well, when the page it runs on was opened for one. */
const approvedRequest = v.object({
  signInRequestId: v.optional(v.string()),
  approvalLinkSecret: v.optional(v.string()),
  /** Ticking "Trust this machine" on the request's page: the name the machine is trusted under. */
  trustedMachineName: v.optional(v.string()),
});

export const registrationOptions = action({
  args: {},
  returns: v.object({ options: v.any() }),
  handler: async (ctx) => {
    const party = await relyingParty();
    // The user handle is drawn before the account exists, because the authenticator stores it and the handle is
    // derived from it. A derived handle can collide, so a fresh one is drawn while it is taken.
    let webAuthnUserId = crypto.randomUUID();
    for (let attempt = 0; attempt < 8 && (await ctx.runQuery(internal.auth.usernameTaken, { username: usernameFor(webAuthnUserId) })); attempt += 1) {
      webAuthnUserId = crypto.randomUUID();
    }
    const username = usernameFor(webAuthnUserId);
    if (await ctx.runQuery(internal.auth.usernameTaken, { username })) throw new Error("could not derive a free handle for a new account");
    const challenge = mintSecret("");
    await ctx.runMutation(internal.auth.storeChallenge, {
      challengeHash: await sha256Hex(challenge),
      purpose: "registration",
      registration: { webAuthnUserId, username },
    });
    return { options: await run(creationOptions({ relyingParty: party, challenge, webAuthnUserId, username, excludeCredentialIds: [] })) };
  },
});

const sealedOrgMasterFields = {
  sealedOrgMaster: v.optional(v.string()),
  orgMasterKeyVersion: v.optional(v.number()),
};

const sealedOrgMasterOption = (input: {
  readonly maybeSealedOrgMaster: Option.Option<string>;
  readonly maybeOrgMasterKeyVersion: Option.Option<number>;
}): Option.Option<SealedValue> =>
  Option.map(Option.all({ sealed: input.maybeSealedOrgMaster, keyVersion: input.maybeOrgMasterKeyVersion }), ({ sealed, keyVersion }) => ({
    sealed,
    keyVersion,
  }));

/**
 * Creates the account and its passkey from the browser's registration response, and opens its first session. The challenge
 * is the sign-up's id. The same call sent again is refused, never answered with a session: whoever captured the request
 * could send it too, and only the passkey proves the person.
 */
export const register = action({
  args: { challenge: v.string(), response: v.any(), ...approvedRequest.fields },
  returns: sessionOpened,
  handler: async (ctx, { challenge, response, ...request }) => {
    const party = await relyingParty();
    const maybeSpent = Option.fromNullOr(
      await ctx.runMutation(internal.auth.spendChallenge, { challengeHash: await sha256Hex(challenge), purpose: "registration" }),
    );
    const registration = Option.getOrThrowWith(
      Option.flatMapNullishOr(maybeSpent, (spent) => spent.registration),
      promptExpired,
    );
    const expectedOrigins = await run(allowedOrigins({ relyingParty: party, response }));
    const passkey = await run(verifyRegistration({ relyingParty: party, expectedOrigins, challenge, response }));
    const sessionToken = mintSecret(SESSION_TOKEN_PREFIX);
    const maybeSealedOrgMaster = await sealOrgMasterForSession(sessionToken);
    const { expiresAt, returnUrl } = await ctx.runMutation(internal.auth.createAccount, {
      ...registration,
      ...passkey,
      tokenHash: await sha256Hex(sessionToken),
      ...Option.match(maybeSealedOrgMaster, {
        onNone: () => ({}),
        onSome: ({ sealed, keyVersion }) => ({ sealedOrgMaster: sealed, orgMasterKeyVersion: keyVersion }),
      }),
      ...request,
    });
    return { sessionToken, expiresAt, username: registration.username, ...optionalField("returnUrl", Option.fromUndefinedOr(returnUrl)) };
  },
});

export const signInOptions = action({
  args: {},
  returns: v.object({ options: v.any() }),
  handler: async (ctx) => {
    const party = await relyingParty();
    const challenge = mintSecret("");
    await ctx.runMutation(internal.auth.storeChallenge, { challengeHash: await sha256Hex(challenge), purpose: "signIn" });
    return { options: await run(authenticationOptions({ relyingParty: party, challenge, allowCredentialIds: [] })) };
  },
});

/** Verifies the browser's assertion against the passkey it names and opens a session for that passkey's account. */
export const signIn = action({
  args: { challenge: v.string(), response: v.any(), ...approvedRequest.fields },
  returns: sessionOpened,
  handler: async (ctx, { challenge, response, ...request }) => {
    const party = await relyingParty();
    Option.getOrThrowWith(
      Option.fromNullOr(await ctx.runMutation(internal.auth.spendChallenge, { challengeHash: await sha256Hex(challenge), purpose: "signIn" })),
      promptExpired,
    );
    // The same answer as a bad signature: whether a passkey is registered is not for an anonymous caller to learn.
    const credentialId = Option.getOrThrowWith(claimedCredentialId(response), notRegistered);
    const passkey = Option.getOrThrowWith(Option.fromNullOr(await ctx.runQuery(internal.auth.passkeyByCredentialId, { credentialId })), notRegistered);
    const expectedOrigins = await run(allowedOrigins({ relyingParty: party, response }));
    await run(verifyAuthentication({ relyingParty: party, expectedOrigins, challenge, response, passkey }));
    const sessionToken = mintSecret(SESSION_TOKEN_PREFIX);
    const maybeSealedOrgMaster = await sealOrgMasterForSession(sessionToken);
    const opened = await ctx.runMutation(internal.auth.openSession, {
      accountId: passkey.accountId,
      passkeyId: passkey.passkeyId,
      tokenHash: await sha256Hex(sessionToken),
      ...Option.match(maybeSealedOrgMaster, {
        onNone: () => ({}),
        onSome: ({ sealed, keyVersion }) => ({ sealedOrgMaster: sealed, orgMasterKeyVersion: keyVersion }),
      }),
      ...request,
    });
    return { sessionToken, ...opened };
  },
});

/**
 * Options for adding a passkey on a phone whose platform does not sync the account's existing passkey (an iCloud Keychain
 * passkey and an Android phone). Only a session a phone link opened gets them, for one passkey (`keychain:openPhoneLink`);
 * any other session adds one through `keychain:authorizeAddPasskey`. The new passkey gets the account's own WebAuthn user
 * handle, and the account's passkeys are excluded, so an authenticator holding one adds nothing.
 */
export const addPasskeyOptions = action({
  args: { sessionToken: v.string() },
  returns: v.object({ options: v.any() }),
  handler: async (ctx, { sessionToken }) => {
    const party = await relyingParty();
    const account = Option.getOrThrowWith(Option.fromNullOr(await ctx.runMutation(internal.auth.accountOfSession, { sessionToken })), sessionEnded);
    const { authorizedBy } = Option.getOrThrowWith(
      Option.fromNullOr(await ctx.runQuery(internal.keychain.phoneLinkAuthorization, { sessionToken })),
      addingTakesAPasskey,
    );
    const challenge = mintSecret("");
    await ctx.runMutation(internal.auth.storeChallenge, {
      challengeHash: await sha256Hex(challenge),
      purpose: "addPasskey",
      accountId: account.accountId,
      sessionId: account.sessionId,
      authorizedBy,
      phoneLink: true,
    });
    return {
      options: await run(
        creationOptions({
          relyingParty: party,
          challenge,
          webAuthnUserId: account.webAuthnUserId,
          username: account.username,
          excludeCredentialIds: account.credentialIds,
        }),
      ),
    };
  },
});

/**
 * Records the passkey the authenticator made for `addPasskeyOptions` or `keychain:authorizeAddPasskey`, on the account
 * of the session those options were issued to.
 */
export const addPasskey = action({
  args: { sessionToken: v.string(), challenge: v.string(), response: v.any(), name: v.optional(v.string()) },
  returns: v.null(),
  handler: async (ctx, { sessionToken, challenge, response, ...named }) => {
    const party = await relyingParty();
    const account = Option.getOrThrowWith(Option.fromNullOr(await ctx.runMutation(internal.auth.accountOfSession, { sessionToken })), sessionEnded);
    const spent = Option.getOrThrowWith(
      Option.fromNullOr(await ctx.runMutation(internal.auth.spendChallenge, { challengeHash: await sha256Hex(challenge), purpose: "addPasskey" })),
      promptExpired,
    );
    const authorizedBy = Option.getOrThrowWith(Option.fromUndefinedOr(spent.authorizedBy), promptExpired);
    // The options were issued to one session; another, of any account, cannot spend them.
    if (
      !Option.contains(Option.fromUndefinedOr(spent.accountId), account.accountId) ||
      !Option.contains(Option.fromUndefinedOr(spent.sessionId), account.sessionId)
    )
      throw sessionEnded();
    const expectedOrigins = await run(allowedOrigins({ relyingParty: party, response }));
    const passkey = await run(verifyRegistration({ relyingParty: party, expectedOrigins, challenge, response }));
    const phoneLink = Option.contains(Option.fromUndefinedOr(spent.phoneLink), true);
    await ctx.runMutation(internal.auth.attachPasskey, { sessionToken, authorizedBy, phoneLink, ...named, ...passkey });
  },
});

/** The session's account, extending the session; null when it is not live. */
export const accountOfSession = internalMutation({
  args: { sessionToken: v.string() },
  returns: v.union(
    v.null(),
    v.object({
      accountId: v.id("accounts"),
      sessionId: v.id("sessions"),
      username: v.string(),
      webAuthnUserId: v.string(),
      credentialIds: v.array(v.string()),
    }),
  ),
  handler: async (ctx, { sessionToken }) => {
    const maybeSession = await extendedSession(ctx.db, sessionToken, Option.some(ctx.scheduler));
    const maybeAccount = await accountOf(ctx.db, maybeSession);
    if (Option.isNone(maybeSession) || Option.isNone(maybeAccount)) return;
    const account = maybeAccount.value;
    const passkeys = await passkeysOf(ctx.db, account._id);
    return {
      accountId: account._id,
      sessionId: maybeSession.value._id,
      username: usernameOf(account),
      webAuthnUserId: account.webAuthnUserId,
      credentialIds: passkeys.map((row) => row.credentialId),
    };
  },
});

/** Whether a passkey with this credential id is registered to any account. */
const isRegistered = async (db: DatabaseReader, credentialId: string): Promise<boolean> =>
  Option.isSome(
    Option.fromNullOr(
      await db
        .query("passkeys")
        .withIndex("by_credential_id", (q) => q.eq("credentialId", credentialId))
        .first(),
    ),
  );

/**
 * Adds the passkey, once the session and the passkey that authorized it are checked again in the transaction that adds
 * it. A phone link's session spends its one permission here, so options it asked for twice add one passkey.
 */
export const attachPasskey = internalMutation({
  args: {
    sessionToken: v.string(),
    authorizedBy: v.id("passkeys"),
    phoneLink: v.boolean(),
    credentialId: v.string(),
    publicKey: v.string(),
    name: v.optional(v.string()),
  },
  returns: v.null(),
  handler: async (ctx, { sessionToken, authorizedBy, phoneLink, credentialId, publicKey, ...named }) => {
    const session = Option.getOrThrowWith(await liveSession(ctx.db, sessionToken), sessionEnded);
    const accountId = session.accountId;
    const maybeAuthorizing = Option.fromNullOr(await ctx.db.get(authorizedBy));
    if (!Option.exists(maybeAuthorizing, (authorizing) => authorizing.accountId === accountId)) throw addingTakesAPasskey();
    if (phoneLink) {
      if (Option.isNone(permissionToAddPasskey(session, Date.now()))) throw addingTakesAPasskey();
      await ctx.db.replace(session._id, Struct.omit(session, ["addsPasskey"]));
    }
    if (await isRegistered(ctx.db, credentialId)) throw new ConvexError("That passkey is already registered.");
    const maybeName = Option.flatMap(Option.fromUndefinedOr(named.name), typedNickname);
    await ctx.db.insert("passkeys", { accountId, credentialId, publicKey, createdAt: Date.now(), ...optionalField("name", maybeName) });
    await enqueueAccountPasskeysSync(syncCtxOf(ctx), { accountId });
  },
});

export const usernameTaken = internalQuery({
  args: { username: v.string() },
  returns: v.boolean(),
  handler: async (ctx, { username }) => await isUsernameTaken(ctx.db, username),
});

/** What a challenge carries of what it was issued for, beside its purpose (`webAuthnChallenges` in the schema). */
const issuedFor = {
  registration: v.optional(v.object({ webAuthnUserId: v.string(), username: v.string() })),
  accountId: v.optional(v.id("accounts")),
  sessionId: v.optional(v.id("sessions")),
  authorizedBy: v.optional(v.id("passkeys")),
  phoneLink: v.optional(v.literal(true)),
  removes: v.optional(v.id("passkeys")),
  deviceId: v.optional(v.id("linkedDevices")),
  requestId: v.optional(v.id("signInRequests")),
};

/** Keeps a challenge until its `expiresAt`, when a scheduled function deletes it. */
async function keepChallenge(ctx: MutationCtx, challenge: WithoutSystemFields<Doc<"webAuthnChallenges">>): Promise<void> {
  const id = await ctx.db.insert("webAuthnChallenges", challenge);
  await ctx.scheduler.runAt(challenge.expiresAt, internal.auth.deleteChallenge, { id });
}

export const storeChallenge = internalMutation({
  args: { challengeHash: v.string(), purpose: challengePurpose, ...issuedFor },
  returns: v.null(),
  handler: async (ctx, args) => {
    await keepChallenge(ctx, { ...args, expiresAt: Date.now() + CHALLENGE_MS });
  },
});

export const deleteChallenge = internalMutation({
  args: { id: v.id("webAuthnChallenges") },
  returns: v.null(),
  handler: async (ctx, { id }) => {
    if (Option.isSome(Option.fromNullOr(await ctx.db.get(id)))) await ctx.db.delete(id);
  },
});

/**
 * Deletes the challenge whatever happens next, so a failed attempt burns it too, and returns it if it was
 * unexpired and issued for this purpose. A sign-up's is remembered as sent in the same transaction, before its account
 * exists, so of two sent at the same moment the second is refused as a repeat.
 */
export const spendChallenge = internalMutation({
  args: { challengeHash: v.string(), purpose: challengePurpose },
  returns: v.union(v.null(), v.object(issuedFor)),
  handler: async (ctx, { challengeHash, purpose }) => {
    const maybeChallenge = Option.fromNullOr(
      await ctx.db
        .query("webAuthnChallenges")
        .withIndex("by_challenge_hash", (q) => q.eq("challengeHash", challengeHash))
        .unique(),
    );
    if (Option.isNone(maybeChallenge)) return;
    const challenge = maybeChallenge.value;
    if (challenge.purpose === "sentSignUp") {
      if (purpose === "registration") throw signUpAlreadySent();
      return;
    }
    await ctx.db.delete(challenge._id);
    if (challenge.expiresAt <= Date.now() || challenge.purpose !== purpose) return;
    if (purpose === "registration") await keepChallenge(ctx, { challengeHash, purpose: "sentSignUp", expiresAt: Date.now() + SENT_SIGN_UP_MS });
    return Struct.pick(challenge, Struct.keys(issuedFor));
  },
});

export const passkeyByCredentialId = internalQuery({
  args: { credentialId: v.string() },
  returns: v.union(v.null(), v.object({ passkeyId: v.id("passkeys"), accountId: v.id("accounts"), credentialId: v.string(), publicKey: v.string() })),
  handler: async (ctx, { credentialId }) =>
    Option.match(
      Option.fromNullOr(
        await ctx.db
          .query("passkeys")
          .withIndex("by_credential_id", (q) => q.eq("credentialId", credentialId))
          .unique(),
      ),
      {
        onNone: () => {},
        onSome: (passkey) => ({ passkeyId: passkey._id, accountId: passkey.accountId, credentialId: passkey.credentialId, publicKey: passkey.publicKey }),
      },
    ),
});

/** The request the ceremony approves as well, as the mutation that opens the session gets it. */
interface RequestToApprove {
  readonly maybeRequestId: Option.Option<string>;
  readonly maybeApprovalLinkSecret: Option.Option<string>;
  readonly maybeTrustedMachineName: Option.Option<string>;
}

/** The session a passkey ceremony opens, on a device not yet known: its check-in says which it is (`linkedDevices.ts`). */
async function insertSession(
  ctx: MutationCtx,
  input: {
    readonly accountId: Id<"accounts">;
    readonly passkeyId: Id<"passkeys">;
    readonly tokenHash: string;
    readonly maybeSealedOrgMaster: Option.Option<SealedValue>;
    readonly request: RequestToApprove;
  },
): Promise<{ readonly expiresAt: number; readonly maybeReturnUrl: Option.Option<string> }> {
  const { accountId, passkeyId, tokenHash, maybeSealedOrgMaster, request } = input;
  const now = Date.now();
  await ctx.db.patch(passkeyId, { lastUsedAt: now });
  const deviceId = await insertDevice(ctx.db, { accountId, kind: "unknown", trusted: false, firstSeenAt: now, lastSignedInAt: now });
  const { sessionId, expiresAt } = await insertAccountSession(ctx.db, {
    accountId,
    tokenHash,
    origin: "browser",
    deviceId,
    maybePasskeyId: Option.some(passkeyId),
    maybeAddsPasskey: Option.none(),
    maybeSealedOrgMaster,
  });
  await recordEvent(ctx.db, { accountId, deviceId, at: now, event: "signIn", outcome: "signedIn", sessionId });
  await enqueueAccountSessionUpsert(syncCtxOf(ctx), { accountId, sessionId });
  let maybeReturnUrl: Option.Option<string> = Option.none();
  if (Option.isSome(request.maybeRequestId)) {
    // A page from before approval links names a request with no proof that its link was opened.
    const secret = Option.getOrThrowWith(request.maybeApprovalLinkSecret, () => new ConvexError(UPDATE_FOR_SESSIONS));
    ({ maybeReturnUrl } = await approveSignInRequest(ctx, {
      requestId: request.maybeRequestId.value,
      maybeApprovalLinkHash: Option.some(await sha256Hex(secret)),
      accountId,
      passkeyId,
      sessionId,
      maybeTrustedMachineName: request.maybeTrustedMachineName,
    }));
  }
  return { expiresAt, maybeReturnUrl };
}

const requestToApprove = (args: Infer<typeof approvedRequest>): RequestToApprove => ({
  maybeRequestId: Option.fromUndefinedOr(args.signInRequestId),
  maybeApprovalLinkSecret: Option.fromUndefinedOr(args.approvalLinkSecret),
  maybeTrustedMachineName: Option.fromUndefinedOr(args.trustedMachineName),
});

/** Account, passkey and session in one transaction: an account without its passkey could never be signed in to. */
export const createAccount = internalMutation({
  args: {
    webAuthnUserId: v.string(),
    username: v.string(),
    credentialId: v.string(),
    publicKey: v.string(),
    tokenHash: v.string(),
    ...sealedOrgMasterFields,
    ...approvedRequest.fields,
  },
  returns: v.object({ expiresAt: v.number(), accountId: v.id("accounts"), returnUrl: v.optional(v.string()) }),
  handler: async (ctx, { webAuthnUserId, username, credentialId, publicKey, tokenHash, ...request }) => {
    if (await isUsernameTaken(ctx.db, username)) {
      throw new ConvexError(`The handle ${username} was taken meanwhile. Try again.`);
    }
    if (await isRegistered(ctx.db, credentialId)) throw new ConvexError("That passkey is already registered. Sign in instead.");
    const now = Date.now();
    const accountId = await ctx.db.insert("accounts", { username, webAuthnUserId, createdAt: now });
    const passkeyId = await ctx.db.insert("passkeys", { accountId, credentialId, publicKey, createdAt: now });
    const { expiresAt, maybeReturnUrl } = await insertSession(ctx, {
      accountId,
      passkeyId,
      tokenHash,
      maybeSealedOrgMaster: sealedOrgMasterOption({
        maybeSealedOrgMaster: Option.fromUndefinedOr(request.sealedOrgMaster),
        maybeOrgMasterKeyVersion: Option.fromUndefinedOr(request.orgMasterKeyVersion),
      }),
      request: requestToApprove(request),
    });
    return { expiresAt, accountId, ...optionalField("returnUrl", maybeReturnUrl) };
  },
});

export const openSession = internalMutation({
  args: { accountId: v.id("accounts"), passkeyId: v.id("passkeys"), tokenHash: v.string(), ...sealedOrgMasterFields, ...approvedRequest.fields },
  returns: v.object({ expiresAt: v.number(), username: v.string(), returnUrl: v.optional(v.string()) }),
  handler: async (ctx, { accountId, passkeyId, tokenHash, ...request }) => {
    const account = Option.getOrThrowWith(Option.fromNullOr(await ctx.db.get(accountId)), notRegistered);
    // The passkey was verified in the action; one removed since opens nothing.
    const maybePasskey = Option.fromNullOr(await ctx.db.get(passkeyId));
    if (!Option.exists(maybePasskey, (passkey) => passkey.accountId === accountId)) throw notRegistered();
    const { expiresAt, maybeReturnUrl } = await insertSession(ctx, {
      accountId,
      passkeyId,
      tokenHash,
      maybeSealedOrgMaster: sealedOrgMasterOption({
        maybeSealedOrgMaster: Option.fromUndefinedOr(request.sealedOrgMaster),
        maybeOrgMasterKeyVersion: Option.fromUndefinedOr(request.orgMasterKeyVersion),
      }),
      request: requestToApprove(request),
    });
    return { expiresAt, username: usernameOf(account), ...optionalField("returnUrl", maybeReturnUrl) };
  },
});
