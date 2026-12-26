import type { AuthenticationResponseJSON } from "@simplewebauthn/server";
import { ConvexError, v } from "convex/values";
import { components, internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { action, internalMutation, internalQuery, mutation, query, type ActionCtx, type DatabaseReader } from "./_generated/server";
import { allowedOrigins } from "./model/androidApps";
import { relyingParty, run } from "./model/ceremony";
import { liveSessionsOf, turnOffApproval } from "./model/linkedDevices";
import { nicknameOf } from "./model/machines";
import { NOT_SIGNED_IN } from "./model/sessions";
import { SIGN_IN_REQUEST_MS } from "./model/signInRequests";
import { CLAIM_SECRET_PREFIX, mintSecret, sha256Hex } from "./model/tokens";
import { authenticationOptions, registrationOptions, verifyAuthentication } from "./model/webAuthn";
import { addPasskeyPermission, nameOf, resolveAndExtendSession, resolveSession } from "./model/beforeOption";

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

type ChangePurpose = "authorizeAddPasskey" | "linkPhone" | "removePasskey" | "enableSessionAdmin" | "approveAsSessionAdmin";

/** What a passkey that is not the account's, or a spent or foreign challenge, is refused with. */
export const PROMPT_EXPIRED = "This passkey prompt expired. Try again.";
export const NOT_THIS_ACCOUNTS_PASSKEY = "Use a passkey this account already has.";

const NO_SUCH_PASSKEY = "That passkey is not one of this account's passkeys.";
const LAST_PASSKEY = "This is the account's only passkey. Add another before removing it.";
const ANOTHER_PASSKEY = "Removing a passkey takes another of this account's passkeys.";

interface SessionPasskeys {
  readonly accountId: Id<"accounts">;
  readonly sessionId: Id<"sessions">;
  readonly username: string;
  readonly webAuthnUserId: string;
  readonly credentialIds: ReadonlyArray<string>;
}

async function sessionPasskeysOf(ctx: ActionCtx, sessionToken: string): Promise<SessionPasskeys> {
  const session = await ctx.runMutation(internal.auth.accountOfSession, { sessionToken });
  if (session === null) throw new ConvexError(NOT_SIGNED_IN);
  return session;
}

/** Assertion options over the account's own passkeys (but the one a removal removes), for one change by this session. */
export async function challengeFor(ctx: ActionCtx, input: {
  readonly sessionToken: string;
  readonly purpose: ChangePurpose;
  readonly deviceId?: Id<"linkedDevices">;
  readonly requestId?: Id<"signInRequests">;
  readonly maybeRemoves?: { readonly passkeyId: Id<"passkeys">; readonly credentialId: string };
}): Promise<{ options: unknown }> {
  const party = await relyingParty();
  const { accountId, sessionId, credentialIds } = await sessionPasskeysOf(ctx, input.sessionToken);
  const removes = input.maybeRemoves;
  const challenge = mintSecret("");
  await ctx.runMutation(internal.auth.storeChallenge, {
    challengeHash: await sha256Hex(challenge), purpose: input.purpose, accountId, sessionId, deviceId: input.deviceId, requestId: input.requestId,
    ...(removes === undefined ? {} : { removes: removes.passkeyId }),
  });
  const allowCredentialIds = credentialIds.filter((credentialId) => credentialId !== removes?.credentialId);
  return { options: await run(authenticationOptions({ relyingParty: party, challenge, allowCredentialIds })) };
}

/**
 * Spends the challenge and verifies that one of the account's own passkeys answered it, for this session and this
 * change. The mutation that makes the change checks the session and the passkey again, since either can end meanwhile.
 */
export async function authorize(ctx: ActionCtx, input: {
  readonly sessionToken: string;
  readonly purpose: ChangePurpose;
  readonly deviceId?: Id<"linkedDevices">;
  readonly requestId?: Id<"signInRequests">;
  readonly challenge: string;
  readonly response: unknown;
  /** The passkey a removal names, which is the one its challenge was issued for and never the one that answers. */
  readonly removes?: string;
}): Promise<SessionPasskeys & { readonly passkeyId: Id<"passkeys"> }> {
  const party = await relyingParty();
  const session = await sessionPasskeysOf(ctx, input.sessionToken);
  const spent = await ctx.runMutation(internal.auth.spendChallenge, { challengeHash: await sha256Hex(input.challenge), purpose: input.purpose });
  if (spent === null || spent.accountId !== session.accountId || spent.sessionId !== session.sessionId || spent.removes !== input.removes || spent.deviceId !== input.deviceId || spent.requestId !== input.requestId) throw new ConvexError(PROMPT_EXPIRED);
  const response = input.response as AuthenticationResponseJSON | null;
  const passkey = await ctx.runQuery(internal.keychain.passkeyOfAccount, {
    accountId: session.accountId,
    credentialId: typeof response?.id === "string" ? response.id : "",
  });
  if (passkey === null || response === null) throw new ConvexError(NOT_THIS_ACCOUNTS_PASSKEY);
  if (passkey.passkeyId === input.removes) throw new ConvexError(ANOTHER_PASSKEY);
  const expectedOrigins = await run(allowedOrigins({ relyingParty: party, response }));
  await run(verifyAuthentication({ relyingParty: party, expectedOrigins, challenge: input.challenge, response, passkey }));
  return { ...session, passkeyId: passkey.passkeyId };
}

/** The account's passkey with this credential id; null for one of another account, as for an unknown one. */
export const passkeyOfAccount = internalQuery({
  args: { accountId: v.id("accounts"), credentialId: v.string() },
  returns: v.union(v.null(), v.object({ passkeyId: v.id("passkeys"), credentialId: v.string(), publicKey: v.string() })),
  handler: async (ctx, { accountId, credentialId }) => {
    const passkey = await ctx.db.query("passkeys").withIndex("by_credential_id", (q) => q.eq("credentialId", credentialId)).unique();
    if (passkey === null || passkey.accountId !== accountId) return null;
    return { passkeyId: passkey._id, credentialId: passkey.credentialId, publicKey: passkey.publicKey };
  },
});

/** Step 1 of adding a passkey on this device: the assertion an existing passkey must answer. */
export const addPasskeyChallenge = action({
  args: { sessionToken: v.string() },
  returns: v.object({ options: v.any() }),
  handler: async (ctx, { sessionToken }) => await challengeFor(ctx, { sessionToken, purpose: "authorizeAddPasskey" }),
});

/**
 * Step 2: verifies that assertion and answers with the options of the new passkey. Their challenge is the permission:
 * it is given to this caller alone, adds one passkey (`auth:addPasskey`) and expires in minutes.
 */
export const authorizeAddPasskey = action({
  args: { sessionToken: v.string(), challenge: v.string(), response: v.any() },
  returns: v.object({ options: v.any() }),
  handler: async (ctx, { sessionToken, challenge, response }) => {
    const authorized = await authorize(ctx, { sessionToken, purpose: "authorizeAddPasskey", challenge, response });
    const creation = mintSecret("");
    await ctx.runMutation(internal.auth.storeChallenge, {
      challengeHash: await sha256Hex(creation),
      purpose: "addPasskey",
      accountId: authorized.accountId,
      sessionId: authorized.sessionId,
      authorizedBy: authorized.passkeyId,
    });
    return {
      options: await run(registrationOptions({
        relyingParty: await relyingParty(),
        challenge: creation,
        webAuthnUserId: authorized.webAuthnUserId,
        username: authorized.username,
        excludeCredentialIds: authorized.credentialIds,
      })),
    };
  },
});

/** Step 1 of adding a phone, on a computer: the assertion an existing passkey must answer. */
export const phoneLinkChallenge = action({
  args: { sessionToken: v.string() },
  returns: v.object({ options: v.any() }),
  handler: async (ctx, { sessionToken }) => await challengeFor(ctx, { sessionToken, purpose: "linkPhone" }),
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
    const { passkeyId } = await authorize(ctx, { sessionToken, purpose: "linkPhone", challenge, response });
    const claimSecret = mintSecret(CLAIM_SECRET_PREFIX);
    const opened = await ctx.runMutation(internal.keychain.storePhoneLink, { sessionToken, passkeyId, claimSecretHash: await sha256Hex(claimSecret) });
    return { ...opened, claimSecret };
  },
});

export const storePhoneLink = internalMutation({
  args: { sessionToken: v.string(), passkeyId: v.id("passkeys"), claimSecretHash: v.string() },
  returns: v.object({ requestId: v.string(), expiresAt: v.number() }),
  handler: async (ctx, { sessionToken, passkeyId, claimSecretHash }) => {
    const session = await resolveAndExtendSession(ctx.db, sessionToken);
    if (session === null) throw new ConvexError(NOT_SIGNED_IN);
    const passkey = await ctx.db.get(passkeyId);
    if (passkey === null || passkey.accountId !== session.accountId) throw new ConvexError(NOT_THIS_ACCOUNTS_PASSKEY);
    const expiresAt = Date.now() + SIGN_IN_REQUEST_MS;
    const id = await ctx.db.insert("signInRequests", { claimSecretHash, expiresAt, approvedAccountId: session.accountId, addsPasskeyAuthorizedBy: passkeyId, openedBySessionId: session._id });
    await ctx.db.patch(passkeyId, { lastUsedAt: Date.now() });
    await ctx.scheduler.runAt(expiresAt, internal.signInRequests.deleteRequest, { id });
    return { requestId: id, expiresAt };
  },
});

/**
 * The live sessions that end with a passkey: each it opened or approved, and each opened before 0.26.0 that it may have
 * been, or with a passkey since removed. The caller's own never does, since another passkey just answered in it.
 */
async function sessionsEndingWith(db: DatabaseReader, input: { readonly passkey: Doc<"passkeys">; readonly caller: Doc<"sessions"> }): Promise<ReadonlyArray<Doc<"sessions">>> {
  const { passkey, caller } = input;
  const passkeys = await db.query("passkeys").withIndex("by_account", (q) => q.eq("accountId", passkey.accountId)).collect();
  const staying = new Set(passkeys.filter(({ _id }) => _id !== passkey._id).map(({ _id }) => _id));
  const unexpired = await db.query("sessions").withIndex("by_account_and_expiry", (q) => q.eq("accountId", passkey.accountId).gt("expiresAt", Date.now())).collect();
  return unexpired.filter((session) => session.revokedAt === undefined && session._id !== caller._id && (session.passkeyId === undefined || !staying.has(session.passkeyId)));
}

/** The account's passkey `passkeyId` names, refusing another account's as an unknown one, and refusing the last one. */
async function removablePasskey(db: DatabaseReader, input: { readonly accountId: Id<"accounts">; readonly passkeyId: string }): Promise<Doc<"passkeys">> {
  const id = db.normalizeId("passkeys", input.passkeyId);
  const passkey = id === null ? null : await db.get(id);
  if (passkey === null || passkey.accountId !== input.accountId) throw new ConvexError(NO_SUCH_PASSKEY);
  const passkeys = await db.query("passkeys").withIndex("by_account", (q) => q.eq("accountId", input.accountId)).take(2);
  if (passkeys.length < 2) throw new ConvexError(LAST_PASSKEY);
  return passkey;
}

const endingDevice = v.object({ deviceId: v.string(), name: v.optional(v.string()), thisDevice: v.boolean() });

/** What removing the passkey would end, checked against the caller's own account before it is read. */
export const removalOf = internalQuery({
  args: { sessionToken: v.string(), passkeyId: v.string() },
  returns: v.object({ passkeyId: v.id("passkeys"), credentialId: v.string(), endsSessions: v.array(endingDevice) }),
  handler: async (ctx, { sessionToken, passkeyId }) => {
    const caller = await resolveSession(ctx.db, sessionToken);
    if (caller === null) throw new ConvexError(NOT_SIGNED_IN);
    const passkey = await removablePasskey(ctx.db, { accountId: caller.accountId, passkeyId });
    const ending = await sessionsEndingWith(ctx.db, { passkey, caller });
    const deviceIds = [...new Set(ending.map(({ deviceId }) => deviceId))].filter((deviceId) => deviceId !== undefined);
    const endsSessions = await Promise.all(deviceIds.map(async (deviceId) => {
      const device = await ctx.db.get(deviceId);
      const name = device === null ? undefined : nameOf(device);
      return { deviceId: deviceId as string, ...(name === undefined ? {} : { name }), thisDevice: deviceId === caller.deviceId };
    }));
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
  handler: async (ctx, { sessionToken, passkeyId }): Promise<{ options: unknown; endsSessions: Array<{ deviceId: string; name?: string; thisDevice: boolean }> }> => {
    const removal: { passkeyId: Id<"passkeys">; credentialId: string; endsSessions: Array<{ deviceId: string; name?: string; thisDevice: boolean }> } =
      await ctx.runQuery(internal.keychain.removalOf, { sessionToken, passkeyId });
    const { options } = await challengeFor(ctx, { sessionToken, purpose: "removePasskey", maybeRemoves: removal });
    return { options, endsSessions: removal.endsSessions };
  },
});

/** Step 2: verifies that assertion, removes the passkey and ends the sessions opened with it, except the caller's. */
export const removePasskey = action({
  args: { sessionToken: v.string(), passkeyId: v.string(), challenge: v.string(), response: v.any() },
  returns: v.object({ sessionsEnded: v.number() }),
  handler: async (ctx, { sessionToken, passkeyId, challenge, response }): Promise<{ sessionsEnded: number }> => {
    const authorized = await authorize(ctx, { sessionToken, purpose: "removePasskey", challenge, response, removes: passkeyId });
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
    const caller = await resolveAndExtendSession(ctx.db, sessionToken);
    if (caller === null) throw new ConvexError(NOT_SIGNED_IN);
    const passkey = await removablePasskey(ctx.db, { accountId: caller.accountId, passkeyId });
    const answering = await ctx.db.get(authorizedBy);
    if (answering === null || answering.accountId !== caller.accountId || answering._id === passkey._id) throw new ConvexError(ANOTHER_PASSKEY);
    const now = Date.now();
    const ending = await sessionsEndingWith(ctx.db, { passkey, caller });
    for (const session of ending) await ctx.db.patch(session._id, { revokedAt: now });
    for (const deviceId of new Set(ending.map(({ deviceId }) => deviceId))) {
      if (deviceId !== undefined && (await ctx.db.get(deviceId)) !== null && (await liveSessionsOf(ctx.db, deviceId)).length === 0) {
        await turnOffApproval(ctx.db, deviceId);
        await ctx.db.patch(deviceId, { sessionAdmin: false });
      }
    }
    // An admin with no remaining live session loses the role if its last session used the removed passkey.
    const devices = await ctx.db.query("linkedDevices").withIndex("by_account", (q) => q.eq("accountId", caller.accountId)).collect();
    for (const device of devices) {
      if (device.sessionAdmin !== true || (await liveSessionsOf(ctx.db, device._id)).length > 0) continue;
      const last = await ctx.db.query("sessions").withIndex("by_device_and_expiry", (q) => q.eq("deviceId", device._id)).order("desc").first();
      if (last?.passkeyId === passkey._id) {
        await turnOffApproval(ctx.db, device._id);
        await ctx.db.patch(device._id, { sessionAdmin: false });
      }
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
    passkeys: v.array(v.object({
      passkeyId: v.string(),
      /** Absent until the person names it. */
      name: v.optional(v.string()),
      addedAt: v.number(),
      /** Absent until it is first used since 0.26.0. */
      lastUsedAt: v.optional(v.number()),
      /** Whether it opened the caller's session, or approved the request that session was claimed from. */
      usedByThisDevice: v.boolean(),
    })),
  }),
  handler: async (ctx, { sessionToken }) => {
    const session = await resolveSession(ctx.db, sessionToken);
    if (session === null) throw new ConvexError(NOT_SIGNED_IN);
    const key = await ctx.runQuery(components.accountKeys.ssh.publicKey, { accountId: session.accountId });
    if (key === null) throw new Error(`account ${session.accountId} has no SSH key; the next deploy creates it`);
    const passkeys = await ctx.db.query("passkeys").withIndex("by_account", (q) => q.eq("accountId", session.accountId)).collect();
    return {
      sshPublicKey: key.publicKey,
      passkeys: passkeys.sort((a, b) => a.createdAt - b.createdAt).map((passkey) => ({
        passkeyId: passkey._id as string,
        ...(passkey.name === undefined ? {} : { name: passkey.name }),
        addedAt: passkey.createdAt,
        ...(passkey.lastUsedAt === undefined ? {} : { lastUsedAt: passkey.lastUsedAt }),
        usedByThisDevice: passkey._id === session.passkeyId,
      })),
    };
  },
});

/** Names one of the account's passkeys; a blank name leaves it without one. */
export const renamePasskey = mutation({
  args: { sessionToken: v.string(), passkeyId: v.string(), name: v.string() },
  returns: v.null(),
  handler: async (ctx, { sessionToken, passkeyId, name }) => {
    const session = await resolveAndExtendSession(ctx.db, sessionToken);
    if (session === null) throw new ConvexError(NOT_SIGNED_IN);
    const id = ctx.db.normalizeId("passkeys", passkeyId);
    const passkey = id === null ? null : await ctx.db.get(id);
    if (passkey === null || passkey.accountId !== session.accountId) throw new ConvexError(NO_SUCH_PASSKEY);
    const typed = nicknameOf({ typed: name, fallback: "" });
    await ctx.db.patch(passkey._id, { name: typed === "" ? undefined : typed });
    return null;
  },
});

/** What authorized this session, opened by a phone link, to add a passkey; null when nothing did, or it was used or ran out. */
export const phoneLinkAuthorization = internalQuery({
  args: { sessionToken: v.string() },
  returns: v.union(v.null(), v.object({ authorizedBy: v.id("passkeys") })),
  handler: async (ctx, { sessionToken }) => {
    const session = await resolveSession(ctx.db, sessionToken);
    const permission = session === null ? undefined : addPasskeyPermission(session, Date.now());
    return permission === undefined ? null : { authorizedBy: permission.authorizedBy };
  },
});
