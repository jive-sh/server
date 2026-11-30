import type { AuthenticationResponseJSON } from "@simplewebauthn/server";
import { ConvexError, v } from "convex/values";
import { components, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { action, internalMutation, internalQuery, mutation, query, type ActionCtx } from "./_generated/server";
import { allowedOrigins } from "./model/androidApps";
import { relyingParty, run } from "./model/ceremony";
import { nicknameOf } from "./model/machines";
import { NOT_SIGNED_IN, addPasskeyPermission, resolveAndExtendSession, resolveSession } from "./model/sessions";
import { SIGN_IN_REQUEST_MS } from "./model/signInRequests";
import { CLAIM_SECRET_PREFIX, mintSecret, sha256Hex } from "./model/tokens";
import { authenticationOptions, registrationOptions, verifyAuthentication } from "./model/webAuthn";

/**
 * Changing which passkeys open the account. A session alone changes none of them: each change takes a fresh assertion
 * from a passkey the account already has, over a challenge issued to that session for that one change and spent by it.
 *
 * - Adding one on this device: `addPasskeyChallenge`, then `authorizeAddPasskey` answers with the options of the new
 *   passkey, whose challenge only this caller learns, then `auth:addPasskey`.
 * - Adding one on a phone that has none: `phoneLinkChallenge` and `openPhoneLink` on the computer open a sign-in request
 *   already approved, and the session the phone claims with it may add one passkey (`auth:addPasskeyOptions`).
 */

type ChangePurpose = "authorizeAddPasskey" | "linkPhone";

/** What a passkey that is not the account's, or a spent or foreign challenge, is refused with. */
export const PROMPT_EXPIRED = "This passkey prompt expired. Try again.";
export const NOT_THIS_ACCOUNTS_PASSKEY = "Use a passkey this account already has.";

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

/** Assertion options over the account's own passkeys, for one change by this session. */
async function challengeFor(ctx: ActionCtx, input: { readonly sessionToken: string; readonly purpose: ChangePurpose }): Promise<{ options: unknown }> {
  const party = await relyingParty();
  const { accountId, sessionId, credentialIds } = await sessionPasskeysOf(ctx, input.sessionToken);
  const challenge = mintSecret("");
  await ctx.runMutation(internal.auth.storeChallenge, { challengeHash: await sha256Hex(challenge), purpose: input.purpose, accountId, sessionId });
  return { options: await run(authenticationOptions({ relyingParty: party, challenge, allowCredentialIds: credentialIds })) };
}

/**
 * Spends the challenge and verifies that one of the account's own passkeys answered it, for this session and this
 * change. The mutation that makes the change checks the session and the passkey again, since either can end meanwhile.
 */
async function authorize(ctx: ActionCtx, input: {
  readonly sessionToken: string;
  readonly purpose: ChangePurpose;
  readonly challenge: string;
  readonly response: unknown;
}): Promise<SessionPasskeys & { readonly passkeyId: Id<"passkeys"> }> {
  const party = await relyingParty();
  const session = await sessionPasskeysOf(ctx, input.sessionToken);
  const spent = await ctx.runMutation(internal.auth.spendChallenge, { challengeHash: await sha256Hex(input.challenge), purpose: input.purpose });
  if (spent === null || spent.accountId !== session.accountId || spent.sessionId !== session.sessionId) throw new ConvexError(PROMPT_EXPIRED);
  const response = input.response as AuthenticationResponseJSON | null;
  const passkey = await ctx.runQuery(internal.keychain.passkeyOfAccount, {
    accountId: session.accountId,
    credentialId: typeof response?.id === "string" ? response.id : "",
  });
  if (passkey === null || response === null) throw new ConvexError(NOT_THIS_ACCOUNTS_PASSKEY);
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

const NO_SUCH_PASSKEY = "That passkey is not one of this account's passkeys.";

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
