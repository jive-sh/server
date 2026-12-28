import { ConvexError, v, type Infer } from "convex/values";
import { Array as Arr, Option, Struct } from "effect";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { action, internalMutation, internalQuery, mutation, query, type ActionCtx, type DatabaseReader } from "./_generated/server";
import { allowedOrigins } from "./model/androidApps";
import { relyingParty, run } from "./model/ceremony";
import { documentOf } from "./model/documents";
import { isSessionAdmin, liveSessionsOf, shownNameOf, turnOffApproval } from "./model/linkedDevices";
import { typedNickname } from "./model/machines";
import { optionalField } from "./model/optionalField";
import { extendedSession, isOnDevice, isRevoked, liveSession, notSignedIn, permissionToAddPasskey } from "./model/sessions";
import { enqueueAccountSessionRevoke } from "./model/sessionSync";
import { SIGN_IN_REQUEST_MS } from "./model/signInRequests";
import { CLAIM_SECRET_PREFIX, mintSecret, sha256Hex } from "./model/tokens";
import { authenticationOptions, claimedCredentialId, registrationOptions, verifyAuthentication } from "./model/webAuthn";
import { publicKeyOf } from "./ssh";

/**
 * Changing which passkeys open the account. A session alone changes none of them: each change takes a fresh assertion
 * from a passkey the account already has, over a challenge issued to that session for that one change and spent by it.
 *
 * - Adding one on this device: `addPasskeyChallenge`, then `authorizeAddPasskey` answers with the options of the new
 *   passkey, whose challenge only this caller learns, then `auth:addPasskey`.
 * - Adding one on a phone that has none: `phoneLinkChallenge` and `openPhoneLink` on the computer open a sign-in request
 *   already approved, and the session the phone claims with it may add one passkey (`auth:addPasskeyOptions`).
 * - Removing one: `removePasskeyChallenge`, which says what it ends, then `removePasskey`. The answer is another of the
 *   account's passkeys, so removing one always leaves one that was just shown to work, and the last can't be removed.
 */

/**
 * One change to an account, and what it is a change of. The challenge issued for it is spent on nothing else. A caller that
 * answers one names the passkey to remove as text, which only has to be the one the challenge was issued for.
 */
export type PasskeyChange<PasskeyName extends string = Id<"passkeys">> =
  | { readonly purpose: "authorizeAddPasskey" | "linkPhone" }
  | { readonly purpose: "removePasskey"; readonly removes: PasskeyName }
  | { readonly purpose: "enableSessionAdmin"; readonly deviceId: Id<"linkedDevices"> }
  | { readonly purpose: "approveAsSessionAdmin"; readonly deviceId: Id<"linkedDevices">; readonly requestId: Id<"signInRequests"> };

const promptExpired = () => new ConvexError("This passkey prompt expired. Try again.");
/** What a passkey that is not the account's is refused with. */
const notThisAccountsPasskey = () => new ConvexError("Use a passkey this account already has.");
const noSuchPasskey = () => new ConvexError("That passkey is not one of this account's passkeys.");
const anotherPasskey = () => new ConvexError("Removing a passkey takes another of this account's passkeys.");
const LAST_PASSKEY = "This is the account's only passkey. Add another before removing it.";

interface SessionPasskeys {
  readonly accountId: Id<"accounts">;
  readonly sessionId: Id<"sessions">;
  readonly username: string;
  readonly webAuthnUserId: string;
  readonly credentialIds: ReadonlyArray<string>;
}

const sessionPasskeysOf = async (ctx: ActionCtx, sessionToken: string): Promise<SessionPasskeys> =>
  Option.getOrThrowWith(Option.fromNullOr(await ctx.runMutation(internal.auth.accountOfSession, { sessionToken })), notSignedIn);

/** Assertion options over these passkeys, for one change by this session. */
async function challengeOver(
  ctx: ActionCtx,
  input: { readonly session: SessionPasskeys; readonly change: PasskeyChange; readonly allowCredentialIds: ReadonlyArray<string> },
): Promise<{ options: unknown }> {
  const party = await relyingParty();
  const { accountId, sessionId } = input.session;
  const challenge = mintSecret("");
  await ctx.runMutation(internal.auth.storeChallenge, { challengeHash: await sha256Hex(challenge), accountId, sessionId, ...input.change });
  return { options: await run(authenticationOptions({ relyingParty: party, challenge, allowCredentialIds: input.allowCredentialIds })) };
}

/** Assertion options over all of the account's own passkeys, for one change by this session. */
export async function challengeFor(ctx: ActionCtx, input: { readonly sessionToken: string; readonly change: PasskeyChange }): Promise<{ options: unknown }> {
  const session = await sessionPasskeysOf(ctx, input.sessionToken);
  return await challengeOver(ctx, { session, change: input.change, allowCredentialIds: session.credentialIds });
}

/** Whether the challenge was issued for exactly this change: the same passkey to remove, device and request, and none where the change names none. */
function isIssuedFor(spent: Pick<Doc<"webAuthnChallenges">, "removes" | "deviceId" | "requestId">, change: PasskeyChange<string>): boolean {
  const isSame = (maybeSpent: Option.Option<string>, maybeAsked: Option.Option<string>) =>
    Option.match(maybeAsked, { onNone: () => Option.isNone(maybeSpent), onSome: (asked) => Option.contains(maybeSpent, asked) });
  const maybeRemoves = change.purpose === "removePasskey" ? Option.some(change.removes) : Option.none();
  const maybeDeviceId = change.purpose === "enableSessionAdmin" || change.purpose === "approveAsSessionAdmin" ? Option.some(change.deviceId) : Option.none();
  const maybeRequestId = change.purpose === "approveAsSessionAdmin" ? Option.some(change.requestId) : Option.none();
  return (
    isSame(Option.fromUndefinedOr(spent.removes), maybeRemoves) &&
    isSame(Option.fromUndefinedOr(spent.deviceId), maybeDeviceId) &&
    isSame(Option.fromUndefinedOr(spent.requestId), maybeRequestId)
  );
}

/**
 * Spends the challenge and verifies that one of the account's own passkeys answered it, for this session and this
 * change. The mutation that makes the change checks the session and the passkey again, since either can end meanwhile.
 */
export async function authorize(
  ctx: ActionCtx,
  input: {
    readonly sessionToken: string;
    readonly change: PasskeyChange<string>;
    readonly challenge: string;
    readonly response: unknown;
  },
): Promise<SessionPasskeys & { readonly passkeyId: Id<"passkeys"> }> {
  const party = await relyingParty();
  const { change, challenge, response } = input;
  const session = await sessionPasskeysOf(ctx, input.sessionToken);
  const maybeSpent = Option.fromNullOr(
    await ctx.runMutation(internal.auth.spendChallenge, { challengeHash: await sha256Hex(challenge), purpose: change.purpose }),
  );
  const isForThis = Option.exists(
    maybeSpent,
    (spent) =>
      Option.contains(Option.fromUndefinedOr(spent.accountId), session.accountId) &&
      Option.contains(Option.fromUndefinedOr(spent.sessionId), session.sessionId) &&
      isIssuedFor(spent, change),
  );
  if (!isForThis) throw promptExpired();
  const credentialId = Option.getOrThrowWith(claimedCredentialId(response), notThisAccountsPasskey);
  const passkey = Option.getOrThrowWith(
    Option.fromNullOr(await ctx.runQuery(internal.keychain.passkeyOfAccount, { accountId: session.accountId, credentialId })),
    notThisAccountsPasskey,
  );
  // The passkey a removal removes is never the one that answers for it.
  if (change.purpose === "removePasskey" && passkey.passkeyId === change.removes) throw anotherPasskey();
  const expectedOrigins = await run(allowedOrigins({ relyingParty: party, response }));
  await run(verifyAuthentication({ relyingParty: party, expectedOrigins, challenge, response, passkey }));
  return { ...session, passkeyId: passkey.passkeyId };
}

/** The account's passkey with this credential id; null for one of another account, as for an unknown one. */
export const passkeyOfAccount = internalQuery({
  args: { accountId: v.id("accounts"), credentialId: v.string() },
  returns: v.union(v.null(), v.object({ passkeyId: v.id("passkeys"), credentialId: v.string(), publicKey: v.string() })),
  handler: async (ctx, { accountId, credentialId }) => {
    const maybePasskey = Option.fromNullOr(
      await ctx.db
        .query("passkeys")
        .withIndex("by_credential_id", (q) => q.eq("credentialId", credentialId))
        .unique(),
    );
    return Option.match(
      Option.filter(maybePasskey, (passkey) => passkey.accountId === accountId),
      {
        onNone: () => {},
        onSome: (passkey) => ({ passkeyId: passkey._id, credentialId: passkey.credentialId, publicKey: passkey.publicKey }),
      },
    );
  },
});

/** Step 1 of adding a passkey on this device: the assertion an existing passkey must answer. */
export const addPasskeyChallenge = action({
  args: { sessionToken: v.string() },
  returns: v.object({ options: v.any() }),
  handler: async (ctx, { sessionToken }) => await challengeFor(ctx, { sessionToken, change: { purpose: "authorizeAddPasskey" } }),
});

/**
 * Step 2: verifies that assertion and answers with the options of the new passkey. Their challenge is the permission:
 * it is given to this caller alone, adds one passkey (`auth:addPasskey`) and expires in minutes.
 */
export const authorizeAddPasskey = action({
  args: { sessionToken: v.string(), challenge: v.string(), response: v.any() },
  returns: v.object({ options: v.any() }),
  handler: async (ctx, { sessionToken, challenge, response }) => {
    const authorized = await authorize(ctx, { sessionToken, change: { purpose: "authorizeAddPasskey" }, challenge, response });
    const creation = mintSecret("");
    await ctx.runMutation(internal.auth.storeChallenge, {
      challengeHash: await sha256Hex(creation),
      purpose: "addPasskey",
      accountId: authorized.accountId,
      sessionId: authorized.sessionId,
      authorizedBy: authorized.passkeyId,
    });
    return {
      options: await run(
        registrationOptions({
          relyingParty: await relyingParty(),
          challenge: creation,
          webAuthnUserId: authorized.webAuthnUserId,
          username: authorized.username,
          excludeCredentialIds: authorized.credentialIds,
        }),
      ),
    };
  },
});

/** Step 1 of adding a phone, on a computer: the assertion an existing passkey must answer. */
export const phoneLinkChallenge = action({
  args: { sessionToken: v.string() },
  returns: v.object({ options: v.any() }),
  handler: async (ctx, { sessionToken }) => await challengeFor(ctx, { sessionToken, change: { purpose: "linkPhone" } }),
});

/**
 * Step 2: verifies that assertion and opens a request it approves, whose claim secret the QR code carries. The request
 * is opened here rather than named by the caller, so no request somebody else holds the claim secret of gets to add a
 * passkey.
 */
export const openPhoneLink = action({
  args: { sessionToken: v.string(), challenge: v.string(), response: v.any() },
  returns: v.object({ requestId: v.string(), claimSecret: v.string(), expiresAt: v.number() }),
  handler: async (ctx, { sessionToken, challenge, response }): Promise<{ requestId: string; claimSecret: string; expiresAt: number }> => {
    const { passkeyId } = await authorize(ctx, { sessionToken, change: { purpose: "linkPhone" }, challenge, response });
    const claimSecret = mintSecret(CLAIM_SECRET_PREFIX);
    const opened = await ctx.runMutation(internal.keychain.storePhoneLink, { sessionToken, passkeyId, claimSecretHash: await sha256Hex(claimSecret) });
    return { ...opened, claimSecret };
  },
});

export const storePhoneLink = internalMutation({
  args: { sessionToken: v.string(), passkeyId: v.id("passkeys"), claimSecretHash: v.string() },
  returns: v.object({ requestId: v.string(), expiresAt: v.number() }),
  handler: async (ctx, { sessionToken, passkeyId, claimSecretHash }) => {
    const session = Option.getOrThrowWith(await extendedSession(ctx.db, sessionToken), notSignedIn);
    const maybePasskey = Option.fromNullOr(await ctx.db.get(passkeyId));
    if (!Option.exists(maybePasskey, (passkey) => passkey.accountId === session.accountId)) throw notThisAccountsPasskey();
    const expiresAt = Date.now() + SIGN_IN_REQUEST_MS;
    const id = await ctx.db.insert("signInRequests", {
      claimSecretHash,
      expiresAt,
      approvedAccountId: session.accountId,
      addsPasskeyAuthorizedBy: passkeyId,
      openedBySessionId: session._id,
    });
    await ctx.db.patch(passkeyId, { lastUsedAt: Date.now() });
    await ctx.scheduler.runAt(expiresAt, internal.signInRequests.deleteRequest, { id });
    return { requestId: id, expiresAt };
  },
});

/**
 * The live sessions that end with a passkey: each it opened or approved, and each opened before 0.26.0 that it may have
 * been, or with a passkey since removed. The caller's own never does, since another passkey just answered in it.
 */
async function sessionsEndingWith(
  db: DatabaseReader,
  input: { readonly passkey: Doc<"passkeys">; readonly caller: Doc<"sessions"> },
): Promise<ReadonlyArray<Doc<"sessions">>> {
  const { passkey, caller } = input;
  const passkeys = await db
    .query("passkeys")
    .withIndex("by_account", (q) => q.eq("accountId", passkey.accountId))
    .collect();
  const staying = new Set(passkeys.filter(({ _id }) => _id !== passkey._id).map(({ _id }) => _id));
  const unexpired = await db
    .query("sessions")
    .withIndex("by_account_and_expiry", (q) => q.eq("accountId", passkey.accountId).gt("expiresAt", Date.now()))
    .collect();
  const isOfStaying = (session: Doc<"sessions">) => Option.exists(Option.fromUndefinedOr(session.passkeyId), (passkeyId) => staying.has(passkeyId));
  return unexpired.filter((session) => !isRevoked(session) && session._id !== caller._id && !isOfStaying(session));
}

/** The account's passkey `passkeyId` names, refusing another account's as an unknown one. */
async function ownPasskey(db: DatabaseReader, input: { readonly accountId: Id<"accounts">; readonly passkeyId: string }): Promise<Doc<"passkeys">> {
  const maybePasskey = await documentOf(db, Option.fromNullOr(db.normalizeId("passkeys", input.passkeyId)));
  return Option.getOrThrowWith(
    Option.filter(maybePasskey, (passkey) => passkey.accountId === input.accountId),
    noSuchPasskey,
  );
}

/** `ownPasskey`, refusing the account's last one. */
async function removablePasskey(db: DatabaseReader, input: { readonly accountId: Id<"accounts">; readonly passkeyId: string }): Promise<Doc<"passkeys">> {
  const passkey = await ownPasskey(db, input);
  const passkeys = await db
    .query("passkeys")
    .withIndex("by_account", (q) => q.eq("accountId", input.accountId))
    .take(2);
  if (passkeys.length < 2) throw new ConvexError(LAST_PASSKEY);
  return passkey;
}

/** The devices of these sessions, each once. */
const devicesOf = (sessions: ReadonlyArray<Doc<"sessions">>): ReadonlyArray<Id<"linkedDevices">> => [
  ...new Set(Arr.getSomes(sessions.map((session) => Option.fromUndefinedOr(session.deviceId)))),
];

const endingDevice = v.object({ deviceId: v.string(), name: v.optional(v.string()), thisDevice: v.boolean() });
const removal = v.object({ passkeyId: v.id("passkeys"), credentialId: v.string(), endsSessions: v.array(endingDevice) });

/** What removing the passkey would end, checked against the caller's own account before it is read. */
export const removalOf = internalQuery({
  args: { sessionToken: v.string(), passkeyId: v.string() },
  returns: removal,
  handler: async (ctx, { sessionToken, passkeyId }) => {
    const caller = Option.getOrThrowWith(await liveSession(ctx.db, sessionToken), notSignedIn);
    const passkey = await removablePasskey(ctx.db, { accountId: caller.accountId, passkeyId });
    const ending = await sessionsEndingWith(ctx.db, { passkey, caller });
    const endsSessions = await Promise.all(
      devicesOf(ending).map(async (deviceId) => {
        const maybeDevice = Option.fromNullOr(await ctx.db.get(deviceId));
        return { deviceId, ...optionalField("name", Option.flatMap(maybeDevice, shownNameOf)), thisDevice: isOnDevice(caller, deviceId) };
      }),
    );
    return { passkeyId: passkey._id, credentialId: passkey.credentialId, endsSessions };
  },
});

/**
 * Step 1 of removing a passkey: which devices have a session that ends with it, and the assertion another of the
 * account's passkeys must answer.
 */
export const removePasskeyChallenge = action({
  args: { sessionToken: v.string(), passkeyId: v.string() },
  returns: v.object({ options: v.any(), endsSessions: v.array(endingDevice) }),
  handler: async (ctx, { sessionToken, passkeyId }): Promise<{ options: unknown; endsSessions: Infer<typeof endingDevice>[] }> => {
    const removed: Infer<typeof removal> = await ctx.runQuery(internal.keychain.removalOf, { sessionToken, passkeyId });
    const session = await sessionPasskeysOf(ctx, sessionToken);
    const { options } = await challengeOver(ctx, {
      session,
      change: { purpose: "removePasskey", removes: removed.passkeyId },
      allowCredentialIds: session.credentialIds.filter((credentialId) => credentialId !== removed.credentialId),
    });
    return { options, endsSessions: removed.endsSessions };
  },
});

/** Step 2: verifies that assertion, removes the passkey and ends the sessions opened with it, except the caller's. */
export const removePasskey = action({
  args: { sessionToken: v.string(), passkeyId: v.string(), challenge: v.string(), response: v.any() },
  returns: v.object({ sessionsEnded: v.number() }),
  handler: async (ctx, { sessionToken, passkeyId, challenge, response }): Promise<{ sessionsEnded: number }> => {
    const authorized = await authorize(ctx, { sessionToken, change: { purpose: "removePasskey", removes: passkeyId }, challenge, response });
    return await ctx.runMutation(internal.keychain.detachPasskey, { sessionToken, passkeyId, authorizedBy: authorized.passkeyId });
  },
});

/**
 * Removes the passkey in one transaction with what it ends, once the session and the passkey that answered are checked
 * again: each can end meanwhile. A device left with no live session gets no more sign-in requests. The caller's session
 * is the answering passkey's from here on, so removing that one later ends it.
 */
export const detachPasskey = internalMutation({
  args: { sessionToken: v.string(), passkeyId: v.string(), authorizedBy: v.id("passkeys") },
  returns: v.object({ sessionsEnded: v.number() }),
  handler: async (ctx, { sessionToken, passkeyId, authorizedBy }) => {
    const caller = Option.getOrThrowWith(await extendedSession(ctx.db, sessionToken), notSignedIn);
    const passkey = await removablePasskey(ctx.db, { accountId: caller.accountId, passkeyId });
    const answering = Option.getOrThrowWith(
      Option.filter(Option.fromNullOr(await ctx.db.get(authorizedBy)), ({ accountId, _id }) => accountId === caller.accountId && _id !== passkey._id),
      anotherPasskey,
    );
    const now = Date.now();
    const ending = await sessionsEndingWith(ctx.db, { passkey, caller });
    for (const session of ending) {
      await ctx.db.patch(session._id, { revokedAt: now });
      await enqueueAccountSessionRevoke(ctx, { accountId: session.accountId, sessionId: session._id, revokedAt: now });
    }
    const isSignedOut = async (deviceId: Id<"linkedDevices">) => (await liveSessionsOf(ctx.db, deviceId)).length === 0;
    const endApproval = async (deviceId: Id<"linkedDevices">) => {
      await turnOffApproval(ctx.db, deviceId);
      await ctx.db.patch(deviceId, { sessionAdmin: false });
    };
    for (const deviceId of devicesOf(ending)) {
      if (Option.isSome(Option.fromNullOr(await ctx.db.get(deviceId))) && (await isSignedOut(deviceId))) await endApproval(deviceId);
    }
    // An admin with no remaining live session loses the role if its last session used the removed passkey.
    const devices = await ctx.db
      .query("linkedDevices")
      .withIndex("by_account", (q) => q.eq("accountId", caller.accountId))
      .collect();
    for (const device of devices) {
      if (!isSessionAdmin(device) || !(await isSignedOut(device._id))) continue;
      const maybeLast = Option.fromNullOr(
        await ctx.db
          .query("sessions")
          .withIndex("by_device_and_expiry", (q) => q.eq("deviceId", device._id))
          .order("desc")
          .first(),
      );
      if (
        Option.contains(
          Option.flatMapNullishOr(maybeLast, (last) => last.passkeyId),
          passkey._id,
        )
      )
        await endApproval(device._id);
    }
    await ctx.db.patch(caller._id, { passkeyId: answering._id });
    await ctx.db.patch(answering._id, { lastUsedAt: now });
    await ctx.db.delete(passkey._id);
    return { sessionsEnded: ending.length };
  },
});

/** The account's SSH public key and passkeys, the oldest first. A query, so asking does not extend the session. */
export const list = query({
  args: { sessionToken: v.string() },
  returns: v.object({
    sshPublicKey: v.string(),
    passkeys: v.array(
      v.object({
        passkeyId: v.string(),
        /** Absent until the person names it. */
        name: v.optional(v.string()),
        addedAt: v.number(),
        /** Absent until it is first used since 0.26.0. */
        lastUsedAt: v.optional(v.number()),
        /** Whether it opened the caller's session, or approved the request that session was claimed from. */
        usedByThisDevice: v.boolean(),
      }),
    ),
  }),
  handler: async (ctx, { sessionToken }) => {
    const session = Option.getOrThrowWith(await liveSession(ctx.db, sessionToken), notSignedIn);
    const key = await publicKeyOf(ctx, session.accountId);
    const passkeys = await ctx.db
      .query("passkeys")
      .withIndex("by_account", (q) => q.eq("accountId", session.accountId))
      .collect();
    return {
      sshPublicKey: key.publicKey,
      passkeys: passkeys
        .sort((a, b) => a.createdAt - b.createdAt)
        .map((passkey) => ({
          passkeyId: passkey._id,
          ...Struct.pick(passkey, ["name", "lastUsedAt"]),
          addedAt: passkey.createdAt,
          usedByThisDevice: Option.contains(Option.fromUndefinedOr(session.passkeyId), passkey._id),
        })),
    };
  },
});

/** Names one of the account's passkeys; a blank name leaves it without one. */
export const renamePasskey = mutation({
  args: { sessionToken: v.string(), passkeyId: v.string(), name: v.string() },
  returns: v.null(),
  handler: async (ctx, { sessionToken, passkeyId, name }) => {
    const session = Option.getOrThrowWith(await extendedSession(ctx.db, sessionToken), notSignedIn);
    const passkey = await ownPasskey(ctx.db, { accountId: session.accountId, passkeyId });
    await ctx.db.replace(passkey._id, { ...Struct.omit(passkey, ["name"]), ...optionalField("name", typedNickname(name)) });
  },
});

/** What authorized this session, opened by a phone link, to add a passkey; null when nothing did, or it was used or ran out. */
export const phoneLinkAuthorization = internalQuery({
  args: { sessionToken: v.string() },
  returns: v.union(v.null(), v.object({ authorizedBy: v.id("passkeys") })),
  handler: async (ctx, { sessionToken }) => {
    const maybePermission = Option.flatMap(await liveSession(ctx.db, sessionToken), (session) => permissionToAddPasskey(session, Date.now()));
    return Option.match(maybePermission, { onNone: () => {}, onSome: Struct.pick(["authorizedBy"]) });
  },
});
