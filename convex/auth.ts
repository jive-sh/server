import type { AuthenticationResponseJSON, RegistrationResponseJSON } from "@simplewebauthn/server";
import { ConvexError, v } from "convex/values";
import { Option } from "effect";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { action, internalMutation, internalQuery, type MutationCtx } from "./_generated/server";
import { allowedOrigins } from "./model/androidApps";
import { relyingParty, run } from "./model/ceremony";
import { nicknameOf } from "./model/machines";
import { usernameFor } from "./model/naming";
import { isUsernameTaken, usernameOf } from "./model/usernames";
import { recordEvent } from "./model/deviceEvents";
import { insertDevice } from "./model/linkedDevices";
import { insertAccountSession } from "./model/sessions";
import { ensureAccountKey } from "./ssh";
import { UPDATE_FOR_SESSIONS } from "./model/sessionAdmins";
import { challengePurpose } from "./schema";
import { SESSION_TOKEN_PREFIX, mintSecret, sha256Hex } from "./model/tokens";
import {
  authenticationOptions,
  registrationOptions as creationOptions,
  verifyAuthentication,
  verifyRegistration,
} from "./model/webAuthn";
import { addPasskeyPermission, approveSignInRequest, resolveAndExtendSession, resolveSession } from "./model/beforeOption";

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

const sessionOpened = v.object({ sessionToken: v.string(), expiresAt: v.number(), username: v.string() });
const SESSION_ENDED = "Sign in again: this session has expired or was signed out.";
const ADDING_TAKES_A_PASSKEY = "Adding a passkey takes one this account already has. On a computer that has one, show a new code with Add a phone, and scan it.";

export const registrationOptions = action({
  args: {},
  returns: v.object({ options: v.any() }),
  handler: async (ctx) => {
    const party = await relyingParty();
    // The user handle is drawn before the account exists, because the authenticator stores it and the handle is
    // derived from it. A derived handle can collide, so a fresh one is drawn while it is taken.
    let webAuthnUserId = crypto.randomUUID();
    for (let attempt = 0; attempt < 8 && await ctx.runQuery(internal.auth.usernameTaken, { username: usernameFor(webAuthnUserId) }); attempt += 1) {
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

/** Creates the account and its passkey from the browser's registration response, and opens its first session. */
export const register = action({
  args: {
    challenge: v.string(),
    response: v.any(),
    signInRequestId: v.optional(v.string()),
    approvalLinkSecret: v.optional(v.string()),
    /** Ticking "Trust this machine" on the request's page: the name the machine is trusted under. */
    trustedMachineName: v.optional(v.string()),
  },
  returns: sessionOpened,
  handler: async (ctx, { challenge, response, signInRequestId, approvalLinkSecret, trustedMachineName }) => {
    const party = await relyingParty();
    const spent = await ctx.runMutation(internal.auth.spendChallenge, { challengeHash: await sha256Hex(challenge), purpose: "registration" });
    if (spent === null || spent.registration === undefined) throw new ConvexError("This passkey prompt expired. Try again.");
    const expectedOrigins = await run(allowedOrigins({ relyingParty: party, response }));
    const passkey = await run(verifyRegistration({ relyingParty: party, expectedOrigins, challenge, response: response as RegistrationResponseJSON }));
    const sessionToken = mintSecret(SESSION_TOKEN_PREFIX);
    const { expiresAt, accountId } = await ctx.runMutation(internal.auth.createAccount, {
      ...spent.registration,
      ...passkey,
      tokenHash: await sha256Hex(sessionToken),
      signInRequestId,
      approvalLinkSecret,
      trustedMachineName,
    });
    // Every account has its SSH key from sign-up; nobody creates one later (Alex, 2026-11-01).
    await ensureAccountKey(ctx, { accountId });
    return { sessionToken, expiresAt, username: spent.registration.username };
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
  args: {
    challenge: v.string(),
    response: v.any(),
    signInRequestId: v.optional(v.string()),
    approvalLinkSecret: v.optional(v.string()),
    /** Ticking "Trust this machine" on the request's page: the name the machine is trusted under. */
    trustedMachineName: v.optional(v.string()),
  },
  returns: sessionOpened,
  handler: async (ctx, { challenge, response, signInRequestId, approvalLinkSecret, trustedMachineName }) => {
    const party = await relyingParty();
    const spent = await ctx.runMutation(internal.auth.spendChallenge, { challengeHash: await sha256Hex(challenge), purpose: "signIn" });
    if (spent === null) throw new ConvexError("This passkey prompt expired. Try again.");
    const credentialId = typeof response?.id === "string" ? response.id : "";
    const passkey = await ctx.runQuery(internal.auth.passkeyByCredentialId, { credentialId });
    // The same answer as a bad signature: whether a passkey is registered is not for an anonymous caller to learn.
    if (passkey === null) throw new ConvexError("That passkey is not registered with Jive.");
    const expectedOrigins = await run(allowedOrigins({ relyingParty: party, response }));
    await run(verifyAuthentication({ relyingParty: party, expectedOrigins, challenge, response: response as AuthenticationResponseJSON, passkey }));
    const sessionToken = mintSecret(SESSION_TOKEN_PREFIX);
    const opened = await ctx.runMutation(internal.auth.openSession, {
      accountId: passkey.accountId,
      passkeyId: passkey.passkeyId,
      tokenHash: await sha256Hex(sessionToken),
      signInRequestId,
      approvalLinkSecret,
      trustedMachineName,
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
    const account = await ctx.runMutation(internal.auth.accountOfSession, { sessionToken });
    if (account === null) throw new ConvexError(SESSION_ENDED);
    const authorization = await ctx.runQuery(internal.keychain.phoneLinkAuthorization, { sessionToken });
    if (authorization === null) throw new ConvexError(ADDING_TAKES_A_PASSKEY);
    const challenge = mintSecret("");
    await ctx.runMutation(internal.auth.storeChallenge, {
      challengeHash: await sha256Hex(challenge),
      purpose: "addPasskey",
      accountId: account.accountId,
      sessionId: account.sessionId,
      authorizedBy: authorization.authorizedBy,
      phoneLink: true,
    });
    return {
      options: await run(creationOptions({
        relyingParty: party,
        challenge,
        webAuthnUserId: account.webAuthnUserId,
        username: account.username,
        excludeCredentialIds: account.credentialIds,
      })),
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
  handler: async (ctx, { sessionToken, challenge, response, name }) => {
    const party = await relyingParty();
    const account = await ctx.runMutation(internal.auth.accountOfSession, { sessionToken });
    if (account === null) throw new ConvexError(SESSION_ENDED);
    const spent = await ctx.runMutation(internal.auth.spendChallenge, { challengeHash: await sha256Hex(challenge), purpose: "addPasskey" });
    if (spent === null || spent.authorizedBy === undefined) throw new ConvexError("This passkey prompt expired. Try again.");
    // The options were issued to one session; another, of any account, cannot spend them.
    if (account.accountId !== spent.accountId || account.sessionId !== spent.sessionId) throw new ConvexError(SESSION_ENDED);
    const expectedOrigins = await run(allowedOrigins({ relyingParty: party, response }));
    const passkey = await run(verifyRegistration({ relyingParty: party, expectedOrigins, challenge, response: response as RegistrationResponseJSON }));
    await ctx.runMutation(internal.auth.attachPasskey, { sessionToken, authorizedBy: spent.authorizedBy, phoneLink: spent.phoneLink === true, ...(name === undefined ? {} : { name }), ...passkey });
    return null;
  },
});

/** The session's account, extending the session; null when it is not live. */
export const accountOfSession = internalMutation({
  args: { sessionToken: v.string() },
  returns: v.union(v.null(), v.object({
    accountId: v.id("accounts"),
    sessionId: v.id("sessions"),
    username: v.string(),
    webAuthnUserId: v.string(),
    credentialIds: v.array(v.string()),
  })),
  handler: async (ctx, { sessionToken }) => {
    const session = await resolveAndExtendSession(ctx.db, sessionToken);
    const account = session === null ? null : await ctx.db.get(session.accountId);
    if (session === null || account === null) return null;
    const passkeys = await ctx.db.query("passkeys").withIndex("by_account", (q) => q.eq("accountId", account._id)).collect();
    return { accountId: account._id, sessionId: session._id, username: usernameOf(account), webAuthnUserId: account.webAuthnUserId, credentialIds: passkeys.map((row) => row.credentialId) };
  },
});

/**
 * Adds the passkey, once the session and the passkey that authorized it are checked again in the transaction that adds
 * it. A phone link's session spends its one permission here, so options it asked for twice add one passkey.
 */
export const attachPasskey = internalMutation({
  args: { sessionToken: v.string(), authorizedBy: v.id("passkeys"), phoneLink: v.boolean(), credentialId: v.string(), publicKey: v.string(), name: v.optional(v.string()) },
  returns: v.null(),
  handler: async (ctx, { sessionToken, authorizedBy, phoneLink, credentialId, publicKey, name }) => {
    const session = await resolveSession(ctx.db, sessionToken);
    if (session === null) throw new ConvexError(SESSION_ENDED);
    const accountId = session.accountId;
    const authorizing = await ctx.db.get(authorizedBy);
    if (authorizing === null || authorizing.accountId !== accountId) throw new ConvexError(ADDING_TAKES_A_PASSKEY);
    if (phoneLink) {
      if (addPasskeyPermission(session, Date.now()) === undefined) throw new ConvexError(ADDING_TAKES_A_PASSKEY);
      await ctx.db.patch(session._id, { addsPasskey: undefined });
    }
    if (await ctx.db.query("passkeys").withIndex("by_credential_id", (q) => q.eq("credentialId", credentialId)).first() !== null) {
      throw new ConvexError("That passkey is already registered.");
    }
    const typed = name === undefined ? "" : nicknameOf({ typed: name, fallback: "" });
    await ctx.db.insert("passkeys", { accountId, credentialId, publicKey, createdAt: Date.now(), ...(typed === "" ? {} : { name: typed }) });
    return null;
  },
});

export const usernameTaken = internalQuery({
  args: { username: v.string() },
  returns: v.boolean(),
  handler: async (ctx, { username }) => await isUsernameTaken(ctx.db, username),
});

export const storeChallenge = internalMutation({
  args: {
    challengeHash: v.string(),
    purpose: challengePurpose,
    registration: v.optional(v.object({ webAuthnUserId: v.string(), username: v.string() })),
    accountId: v.optional(v.id("accounts")),
    sessionId: v.optional(v.id("sessions")),
    authorizedBy: v.optional(v.id("passkeys")),
    phoneLink: v.optional(v.literal(true)),
    removes: v.optional(v.id("passkeys")),
    deviceId: v.optional(v.id("linkedDevices")),
    requestId: v.optional(v.id("signInRequests")),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const expiresAt = Date.now() + CHALLENGE_MS;
    const id = await ctx.db.insert("webAuthnChallenges", { ...args, expiresAt });
    await ctx.scheduler.runAt(expiresAt, internal.auth.deleteChallenge, { id });
    return null;
  },
});

export const deleteChallenge = internalMutation({
  args: { id: v.id("webAuthnChallenges") },
  returns: v.null(),
  handler: async (ctx, { id }) => {
    if (await ctx.db.get(id) !== null) await ctx.db.delete(id);
    return null;
  },
});

/**
 * Deletes the challenge whatever happens next, so a failed attempt burns it too, and returns it if it was
 * unexpired and issued for this purpose.
 */
export const spendChallenge = internalMutation({
  args: { challengeHash: v.string(), purpose: challengePurpose },
  returns: v.union(v.null(), v.object({
    registration: v.optional(v.object({ webAuthnUserId: v.string(), username: v.string() })),
    accountId: v.optional(v.id("accounts")),
    sessionId: v.optional(v.id("sessions")),
    authorizedBy: v.optional(v.id("passkeys")),
    phoneLink: v.optional(v.literal(true)),
    removes: v.optional(v.id("passkeys")),
    deviceId: v.optional(v.id("linkedDevices")),
    requestId: v.optional(v.id("signInRequests")),
  })),
  handler: async (ctx, { challengeHash, purpose }) => {
    const challenge = await ctx.db.query("webAuthnChallenges").withIndex("by_challenge_hash", (q) => q.eq("challengeHash", challengeHash)).unique();
    if (challenge === null) return null;
    await ctx.db.delete(challenge._id);
    if (challenge.expiresAt <= Date.now() || challenge.purpose !== purpose) return null;
    return {
      ...(challenge.registration === undefined ? {} : { registration: challenge.registration }),
      ...(challenge.accountId === undefined ? {} : { accountId: challenge.accountId }),
      ...(challenge.sessionId === undefined ? {} : { sessionId: challenge.sessionId }),
      ...(challenge.authorizedBy === undefined ? {} : { authorizedBy: challenge.authorizedBy }),
      ...(challenge.phoneLink === undefined ? {} : { phoneLink: challenge.phoneLink }),
      ...(challenge.deviceId === undefined ? {} : { deviceId: challenge.deviceId }),
      ...(challenge.requestId === undefined ? {} : { requestId: challenge.requestId }),
      ...(challenge.removes === undefined ? {} : { removes: challenge.removes }),
    };
  },
});

export const passkeyByCredentialId = internalQuery({
  args: { credentialId: v.string() },
  returns: v.union(v.null(), v.object({ passkeyId: v.id("passkeys"), accountId: v.id("accounts"), credentialId: v.string(), publicKey: v.string() })),
  handler: async (ctx, { credentialId }) => {
    const passkey = await ctx.db.query("passkeys").withIndex("by_credential_id", (q) => q.eq("credentialId", credentialId)).unique();
    return passkey === null ? null : { passkeyId: passkey._id, accountId: passkey.accountId, credentialId: passkey.credentialId, publicKey: passkey.publicKey };
  },
});

/** The session a passkey ceremony opens, on a device not yet known: its check-in says which it is (`linkedDevices.ts`). */
async function insertSession(ctx: MutationCtx, input: {
  readonly accountId: Id<"accounts">;
  readonly passkeyId: Id<"passkeys">;
  readonly tokenHash: string;
  readonly signInRequestId: string | undefined;
  readonly approvalLinkSecret: string | undefined;
  readonly trustedMachineName: string | undefined;
}): Promise<{ readonly expiresAt: number }> {
  const { accountId, passkeyId, tokenHash } = input;
  const now = Date.now();
  await ctx.db.patch(passkeyId, { lastUsedAt: now });
  const deviceId = await insertDevice(ctx.db, { accountId, kind: "unknown", trusted: false, firstSeenAt: now, lastSignedInAt: now });
  const { sessionId, expiresAt } = await insertAccountSession(ctx.db, { accountId, tokenHash, origin: "browser", deviceId, maybePasskeyId: Option.some(passkeyId), maybeAddsPasskey: Option.none() });
  await recordEvent(ctx.db, { accountId, deviceId, at: now, event: "signIn", outcome: "signedIn", sessionId });
  if (input.signInRequestId !== undefined) {
    if (input.approvalLinkSecret === undefined) throw new ConvexError(UPDATE_FOR_SESSIONS);
    await approveSignInRequest(ctx, { approvalLinkHash: await sha256Hex(input.approvalLinkSecret), requestId: input.signInRequestId, accountId, passkeyId, sessionId, maybeTrustedMachineName: input.trustedMachineName });
  }
  return { expiresAt };
}

/** Account, passkey and session in one transaction: an account without its passkey could never be signed in to. */
export const createAccount = internalMutation({
  args: {
    webAuthnUserId: v.string(),
    username: v.string(),
    credentialId: v.string(),
    publicKey: v.string(),
    tokenHash: v.string(),
    signInRequestId: v.optional(v.string()),
    approvalLinkSecret: v.optional(v.string()),
    trustedMachineName: v.optional(v.string()),
  },
  returns: v.object({ expiresAt: v.number(), accountId: v.id("accounts") }),
  handler: async (ctx, { webAuthnUserId, username, credentialId, publicKey, tokenHash, signInRequestId, approvalLinkSecret, trustedMachineName }) => {
    if (await isUsernameTaken(ctx.db, username)) {
      throw new ConvexError(`The handle ${username} was taken meanwhile. Try again.`);
    }
    if (await ctx.db.query("passkeys").withIndex("by_credential_id", (q) => q.eq("credentialId", credentialId)).first() !== null) {
      throw new ConvexError("That passkey is already registered. Sign in instead.");
    }
    const now = Date.now();
    const accountId = await ctx.db.insert("accounts", { username, webAuthnUserId, createdAt: now });
    const passkeyId = await ctx.db.insert("passkeys", { accountId, credentialId, publicKey, createdAt: now });
    const { expiresAt } = await insertSession(ctx, { accountId, passkeyId, tokenHash, signInRequestId, approvalLinkSecret, trustedMachineName });
    return { expiresAt, accountId };
  },
});

export const openSession = internalMutation({
  args: { accountId: v.id("accounts"), passkeyId: v.id("passkeys"), tokenHash: v.string(), signInRequestId: v.optional(v.string()), approvalLinkSecret: v.optional(v.string()), trustedMachineName: v.optional(v.string()) },
  returns: v.object({ expiresAt: v.number(), username: v.string() }),
  handler: async (ctx, { accountId, passkeyId, tokenHash, signInRequestId, approvalLinkSecret, trustedMachineName }) => {
    const account = await ctx.db.get(accountId);
    // The passkey was verified in the action; one removed since opens nothing.
    const passkey = await ctx.db.get(passkeyId);
    if (account === null || passkey === null || passkey.accountId !== accountId) throw new ConvexError("That passkey is not registered with Jive.");
    const { expiresAt } = await insertSession(ctx, { accountId, passkeyId, tokenHash, signInRequestId, approvalLinkSecret, trustedMachineName });
    return { expiresAt, username: usernameOf(account) };
  },
});
