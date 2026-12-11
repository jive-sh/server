import { signInCaller as caller, executableCaller, storedCaller } from "./model/signInCallers";
import { approvalRegistrations } from "./model/approvalDevices";
import { adminSession } from "./model/sessionAdmins";
import { challengeFor, authorize } from "./keychain";
import { ConvexError, v } from "convex/values";
import { Effect } from "effect";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { action, internalAction, internalMutation, internalQuery, mutation, query, type DatabaseReader, type DatabaseWriter } from "./_generated/server";
import { coarseLocationOf } from "./model/ipLocation";
import { OPEN_SIGNATURE_WINDOW_MS, claimMessage, openMessage, verifyMachineSignature } from "./model/machineKeys";
import { machineKeyNameOf } from "./model/naming";
import { EVENTS_KEPT_MS, changeEvent, expireRequestEvents, eventOfRequest, recordEvent } from "./model/deviceEvents";
import { deviceWithKey, insertDevice, isUnnamedComputer, joinDevices, signedOutSince } from "./model/linkedDevices";
import { extendLiveSession, insertAccountSession, resolveSession } from "./model/sessions";
import { approveSignInRequest, SIGN_IN_REQUEST_MS, UNUSABLE_SIGN_IN_REQUEST, describeMachine, isPending, isUnidentifiedMachine, jiveVersionOf } from "./model/signInRequests";
import { CLAIM_SECRET_PREFIX, SESSION_TOKEN_PREFIX, mintSecret, sha256Hex } from "./model/tokens";
import { requestMachineLabel } from "./schema";
import { relyingPartyOf } from "./model/webAuthn";

/**
 * Signing in a program on a person's machine (a CLI or the Jive daemon), which holds no passkey and opens no
 * page of its own:
 *
 * 1. The program calls `open` and keeps the claim secret, which only it ever holds.
 * 2. The person opens `loginUrl` (`https://jive.sh/login?request=<id>`) and signs in or registers with a passkey;
 *    that ceremony approves the request (`auth.ts`). There is no code to compare (Alex, 2026-11-01: "a human just
 *    signs in with the passkey. none of this code bullshit").
 * 3. The program calls `claim` with the claim secret until it answers `approved`, with a session token of the
 *    program's own; a request is claimed once.
 *
 * A program on a person's machine opens its request through `jive-daemon`, which signs it with the machine's key and
 * names the programs asking (`openForMachine`, reached at `POST /sign-in-requests` in `http.ts` so the server sees the
 * address it came from); the approval page and the phone show that machine, its trust label and those programs, and
 * only that machine can claim the session. `open` without a machine stays for the Jive app and for jive 0.12 and older.
 *
 * Nothing passes through the page to the program, and the browser's session and the program's are separate.
 * Every call is plain Convex, so a program reaches them with `ConvexHttpClient` or `POST /api/action`.
 */

export const open = action({
  args: {
    /**
     * The program's last session token, expired or not, which names the account whose approval devices the
     * request is pushed to (`approvalDevices.ts`). A revoked or unknown token pushes to nobody. A handle would not
     * do: anyone knowing it could send that person approval prompts, and one mistaken tap would hand them a session.
     */
    previousSessionToken: v.optional(v.string()),
  },
  returns: v.object({
    requestId: v.string(),
    claimSecret: v.string(),
    loginUrl: v.string(),
    expiresAt: v.number(),
    /** How many phones the request was pushed to, so the program can say to approve it there. */
    approvalDevices: v.number(),
  }),
  handler: async (ctx, { previousSessionToken }) => {
    const relyingParty = await Effect.runPromise(relyingPartyOf(process.env.WEBSITE_DOMAIN));
    const claimSecret = mintSecret(CLAIM_SECRET_PREFIX);
    const approvalLinkSecret = mintSecret("");
    const { requestId, expiresAt, approvalDevices } = await ctx.runMutation(internal.signInRequests.store, {
      claimSecretHash: await sha256Hex(claimSecret),
      approvalLinkHash: await sha256Hex(approvalLinkSecret),
      ...(previousSessionToken === undefined ? {} : { previousSessionTokenHash: await sha256Hex(previousSessionToken) }),
    });
    return { requestId, claimSecret, loginUrl: `${relyingParty.origin}/login?request=${requestId}&approval=${approvalLinkSecret}`, expiresAt, approvalDevices };
  },
});

const machine = v.object({ publicKey: v.string(), osName: v.string(), keyStorage: v.string() });
const storedMachine = v.object({ publicKey: v.string(), osName: v.string(), keyStorage: v.string(), keyName: v.optional(v.string()) });
const location = v.object({
      city: v.optional(v.string()),
      region: v.optional(v.string()),
      countryCode: v.optional(v.string()),
      latitude: v.number(),
      longitude: v.number(),
    });

export const store = internalMutation({
  args: {
    claimSecretHash: v.string(),
    approvalLinkHash: v.optional(v.string()),
    previousSessionTokenHash: v.optional(v.string()),
    machine: v.optional(storedMachine),
    callers: v.optional(v.array(caller)),
    jiveVersion: v.optional(v.string()),
    ipAddress: v.optional(v.string()),
    location: v.optional(location),
  },
  returns: v.object({ requestId: v.string(), expiresAt: v.number(), approvalDevices: v.number() }),
  handler: async (ctx, { claimSecretHash, approvalLinkHash, previousSessionTokenHash, machine, callers, jiveVersion, ipAddress, location: where }) => {
    const expiresAt = Date.now() + SIGN_IN_REQUEST_MS;
    const maybePrevious = previousSessionTokenHash === undefined ? undefined : await previousSessionOf(ctx.db, previousSessionTokenHash);
    const maybeAccountId = maybePrevious?.accountId;
    const id = await ctx.db.insert("signInRequests", {
      claimSecretHash,
      approvalLinkHash,
      expiresAt,
      ...(machine === undefined ? {} : { machine }),
      ...(callers === undefined ? {} : { callers }),
      ...(jiveVersion === undefined ? {} : { jiveVersion }),
      ...(ipAddress === undefined ? {} : { ipAddress }),
      ...(where === undefined ? {} : { location: where }),
      ...(maybePrevious === undefined ? {} : { forAccountId: maybePrevious.accountId, previousSignInAt: maybePrevious.createdAt }),
      ...(maybePrevious?.deviceId === undefined ? {} : { previousDeviceId: maybePrevious.deviceId }),
    });
    // Anyone may open a request, so each is deleted when it expires. An unclaimed one granted nothing.
    await ctx.scheduler.runAt(expiresAt, internal.signInRequests.deleteRequest, { id });
    if (maybeAccountId === undefined) return { requestId: id, expiresAt, approvalDevices: 0 };
    const machineDevice = machine === undefined ? null : await deviceWithKey(ctx.db, { accountId: maybeAccountId, publicKey: machine.publicKey });
    // Whoever holds a session's token can name it as their last one, so it says which device asks only when the token is
    // all that device has. A machine's key says it, once the account has let that machine in.
    const maybePreviousDevice = machine !== undefined || maybePrevious?.deviceId === undefined ? null : await ctx.db.get(maybePrevious.deviceId);
    const askingDevice = machineDevice ?? (maybePreviousDevice !== null && isUnnamedComputer(maybePreviousDevice) ? maybePreviousDevice : null);
    const maybeDeviceId = askingDevice?._id;
    const shownMachine = machine === undefined ? undefined : await describeMachine(ctx.db, { accountId: maybeAccountId, machine });
    await recordEvent(ctx.db, {
      accountId: maybeAccountId,
      at: Date.now(),
      machine: shownMachine && { name: shownMachine.name, trusted: shownMachine.trusted, keyName: shownMachine.keyName },
      jiveVersion: machine === undefined ? "0.12 or older" : jiveVersion,
      event: "request",
      outcome: "pending",
      requestId: id,
      ...(maybeDeviceId === undefined ? {} : { deviceId: maybeDeviceId }),
      ...(callers === undefined ? {} : { callers }),
      ...(ipAddress === undefined ? {} : { ipAddress }),
      ...(where === undefined ? {} : { location: where }),
    });
    const devices = await approvalRegistrations(ctx.db, maybeAccountId);
    if (devices.length > 0) {
      await ctx.scheduler.runAfter(0, internal.approvalDevices.pushSignInRequest, { accountId: maybeAccountId, requestId: id, expiresAt });
    }
    return { requestId: id, expiresAt, approvalDevices: devices.length };
  },
});

/** The account a session token was issued to and when, expired or not; undefined when it is unknown, was revoked, its device was signed out since, or the passkey that opened it was removed. */
async function previousSessionOf(db: DatabaseReader, tokenHash: string): Promise<{ readonly accountId: Id<"accounts">; readonly createdAt: number; readonly deviceId: Id<"linkedDevices"> | undefined } | undefined> {
  const session = await db.query("sessions").withIndex("by_token_hash", (q) => q.eq("tokenHash", tokenHash)).unique();
  const device = session?.deviceId === undefined ? null : await db.get(session.deviceId);
  if (session?.passkeyId !== undefined && await db.get(session.passkeyId) === null) return undefined;
  return session === null || session.revokedAt !== undefined || signedOutSince(device, session.createdAt) ? undefined : { accountId: session.accountId, createdAt: session.createdAt, deviceId: session.deviceId };
}

export const deleteRequest = internalMutation({
  args: { id: v.id("signInRequests") },
  returns: v.null(),
  handler: async (ctx, { id }) => {
    if (await ctx.db.get(id) !== null) await ctx.db.delete(id);
    await expireRequestEvents(ctx.db, id);
    return null;
  },
});

const opened = v.object({ requestId: v.string(), claimSecret: v.string(), loginUrl: v.string(), expiresAt: v.number(), approvalDevices: v.number() });

/**
 * Opens a request for `jive-daemon` on behalf of the programs in `callers`, after checking the machine signed
 * `openMessage` with its key within `OPEN_SIGNATURE_WINDOW_MS`. `http.ts` calls it with the address the request came
 * from. Refuses with a reason the daemon logs.
 */
export const openForMachine = internalAction({
  args: {
    previousSessionToken: v.optional(v.string()),
    machine,
    signedAt: v.number(),
    signature: v.string(),
    callers: v.array(caller),
    jiveVersion: v.optional(v.string()),
    ipAddress: v.optional(v.string()),
  },
  returns: v.union(v.object({ status: v.literal("opened"), request: opened }), v.object({ status: v.literal("refused"), reason: v.string() })),
  handler: async (ctx, { previousSessionToken, machine: opener, signedAt, signature, callers, jiveVersion, ipAddress }) => {
    if (Math.abs(Date.now() - signedAt) > OPEN_SIGNATURE_WINDOW_MS) {
      return { status: "refused", reason: "the machine's clock is more than 5 minutes from Jive's; set the clock right and try again" } as const;
    }
    if (!await verifyMachineSignature({ publicKey: opener.publicKey, message: openMessage({ publicKey: opener.publicKey, signedAt }), signature })) {
      return { status: "refused", reason: "the request was not signed by the machine key it names" } as const;
    }
    const relyingParty = await Effect.runPromise(relyingPartyOf(process.env.WEBSITE_DOMAIN));
    const claimSecret = mintSecret(CLAIM_SECRET_PREFIX);
    const approvalLinkSecret = mintSecret("");
    const where = ipAddress === undefined ? undefined : await coarseLocationOf(ipAddress);
    const { requestId, expiresAt, approvalDevices } = await ctx.runMutation(internal.signInRequests.store, {
      claimSecretHash: await sha256Hex(claimSecret),
      approvalLinkHash: await sha256Hex(approvalLinkSecret),
      ...(previousSessionToken === undefined ? {} : { previousSessionTokenHash: await sha256Hex(previousSessionToken) }),
      machine: {
        publicKey: opener.publicKey,
        osName: opener.osName.trim().slice(0, 80),
        keyStorage: opener.keyStorage,
        keyName: await machineKeyNameOf(opener.publicKey),
      },
      callers: callers.slice(0, MAX_CALLERS).map(storedCaller),
      ...(jiveVersion === undefined ? {} : { jiveVersion: jiveVersion.slice(0, 40) }),
      ...(ipAddress === undefined ? {} : { ipAddress }),
      ...(where === undefined ? {} : { location: where }),
    });
    return { status: "opened", request: { requestId, claimSecret, loginUrl: `${relyingParty.origin}/login?request=${requestId}&approval=${approvalLinkSecret}`, expiresAt, approvalDevices } } as const;
  },
});

/** Maximum number of callers recorded on one request. */
const MAX_CALLERS = 10;

/**
 * Another program asked `jive-daemon` to sign in while this request waited: it joins the request instead of opening
 * its own, so the person sees one prompt naming both. The claim secret proves the daemon opened the request.
 */
export const addCaller = action({
  args: { requestId: v.string(), claimSecret: v.string(), caller },
  returns: v.union(v.literal("added"), v.literal("gone")),
  handler: async (ctx, { requestId, claimSecret, caller: joining }) =>
    await ctx.runMutation(internal.signInRequests.appendCaller, { requestId, claimSecretHash: await sha256Hex(claimSecret), caller: storedCaller(joining) }),
});

export const appendCaller = internalMutation({
  args: { requestId: v.string(), claimSecretHash: v.string(), caller },
  returns: v.union(v.literal("added"), v.literal("gone")),
  handler: async (ctx, { requestId, claimSecretHash, caller: joining }) => {
    const id = ctx.db.normalizeId("signInRequests", requestId);
    const request = id === null ? null : await ctx.db.get(id);
    if (request === null || request.claimSecretHash !== claimSecretHash || !isPending(request)) return "gone";
    const callers = (request.callers ?? []).map(storedCaller);
    if (callers.length < MAX_CALLERS) {
      await ctx.db.patch(request._id, { callers: [...callers, joining] });
      const event = request.forAccountId === undefined ? null : await eventOfRequest(ctx.db, { requestId: request._id, accountId: request.forAccountId });
      if (event !== null) await ctx.db.patch(event._id, { callers: [...callers, joining] });
    }
    return "added";
  },
});

/** Whether the request the login page names is still pending; null when it is unknown, expired or claimed. */
export const describe = query({
  args: { requestId: v.string() },
  returns: v.union(v.null(), v.object({
    status: v.union(v.literal("pending"), v.literal("approved")),
    /** Absent for a request with no machine key (the Jive app, jive 0.12 and older). */
    machine: v.optional(v.object({ name: v.string(), osName: v.string(), trusted: v.boolean(), keyStorage: v.string(), keyName: v.optional(v.string()) })),
    callers: v.array(v.object({ programs: v.array(v.string()) })),
    /** When the request was made. */
    requestedAt: v.number(),
    /** The version of jive that made it; absent when it doesn't say. */
    jiveVersion: v.optional(v.string()),
    ipAddress: v.optional(v.string()),
    location: v.optional(location),
    /**
     * Present for a program's request that names no machine (jive 0.12 or older): a machine Jive can't identify, shown
     * as a warning. `previousSignInAt` is when that machine last signed in. Absent for the Jive app's own requests.
     */
    unidentifiedMachine: v.optional(v.object({ previousSignInAt: v.optional(v.number()) })),
  })),
  handler: async (ctx, { requestId }) => {
    const id = ctx.db.normalizeId("signInRequests", requestId);
    const request = id === null ? null : await ctx.db.get(id);
    if (request === null || !isPending(request)) return null;
    const jiveVersion = jiveVersionOf(request);
    const machineShown = request.machine === undefined ? undefined : await describeMachine(ctx.db, { accountId: request.forAccountId, machine: request.machine });
    return {
      status: request.approvedAccountId === undefined ? "pending" : "approved",
      ...(machineShown === undefined ? {} : { machine: machineShown }),
      callers: (request.callers ?? []).map(executableCaller),
      requestedAt: request._creationTime,
      ...(jiveVersion === undefined ? {} : { jiveVersion }),
      ...(request.ipAddress === undefined ? {} : { ipAddress: request.ipAddress }),
      ...(request.location === undefined ? {} : { location: request.location }),
      ...(isUnidentifiedMachine(request) ? { unidentifiedMachine: request.previousSignInAt === undefined ? {} : { previousSignInAt: request.previousSignInAt } } : {}),
    } as const;
  },
});

/** Only the account's retained history can describe a request after expiry. */
export const expiredDetails = query({
  args: { requestId: v.string(), sessionToken: v.string() },
  returns: v.union(v.null(), v.object({
    callers: v.array(v.object({ programs: v.array(v.string()) })),
    requestedAt: v.number(),
    machine: v.optional(requestMachineLabel),
    jiveVersion: v.optional(v.string()),
    ipAddress: v.optional(v.string()),
    location: v.optional(location),
  })),
  handler: async (ctx, { requestId, sessionToken }) => {
    const id = ctx.db.normalizeId("signInRequests", requestId);
    const session = await resolveSession(ctx.db, sessionToken);
    if (id === null || session === null) return null;
    const event = await eventOfRequest(ctx.db, { requestId: id, accountId: session.accountId });
    if (event === null || event.at <= Date.now() - EVENTS_KEPT_MS) return null;
    if (event.outcome !== "expired") {
      if (event.outcome !== "pending") return null;
      const request = await ctx.db.get(id);
      if (request === null || request.expiresAt > Date.now() || request.approvedAt !== undefined
          || request.refusedAt !== undefined || request.claimedAt !== undefined) return null;
    }
    return {
      requestedAt: event.at,
      callers: (event.callers ?? []).map(executableCaller),
      machine: event.machine,
      jiveVersion: event.jiveVersion,
      ipAddress: event.ipAddress,
      location: event.location,
    };
  },
});

/**
 * The program asks whether its request was approved. `gone` covers unknown, expired, already claimed and a wrong
 * claim secret alike, so a guesser learns nothing.
 */
export const claim = action({
  args: {
    requestId: v.string(),
    claimSecret: v.string(),
    /** The machine key's signature of `claimMessage(requestId)`; required for a request opened with a machine key. */
    signature: v.optional(v.string()),
  },
  returns: v.union(
    v.object({ status: v.literal("pending") }),
    v.object({ status: v.literal("approved"), sessionToken: v.string(), expiresAt: v.number() }),
    v.object({ status: v.literal("gone") }),
  ),
  handler: async (ctx, { requestId, claimSecret, signature }) => {
    const maybeMachineKey = await ctx.runQuery(internal.signInRequests.machineKeyOf, { requestId });
    if (maybeMachineKey !== null) {
      const proven = signature !== undefined && await verifyMachineSignature({ publicKey: maybeMachineKey, message: claimMessage(requestId), signature });
      if (!proven) return { status: "gone" } as const;
    }
    const sessionToken = mintSecret(SESSION_TOKEN_PREFIX);
    const outcome = await ctx.runMutation(internal.signInRequests.claimWithToken, {
      requestId,
      claimSecretHash: await sha256Hex(claimSecret),
      tokenHash: await sha256Hex(sessionToken),
    });
    return outcome.status === "approved" ? { status: "approved", sessionToken, expiresAt: outcome.expiresAt } as const : outcome;
  },
});

/** How long the session a phone link opened may add its passkey: as long as the link itself could be claimed. */
const ADD_PASSKEY_MS = SIGN_IN_REQUEST_MS;

/** Marks the request claimed and opens the program's session in one transaction, so a request yields one session. */
export const claimWithToken = internalMutation({
  args: { requestId: v.string(), claimSecretHash: v.string(), tokenHash: v.string() },
  returns: v.union(
    v.object({ status: v.literal("pending") }),
    v.object({ status: v.literal("approved"), expiresAt: v.number() }),
    v.object({ status: v.literal("gone") }),
  ),
  handler: async (ctx, { requestId, claimSecretHash, tokenHash }) => {
    const id = ctx.db.normalizeId("signInRequests", requestId);
    const request = id === null ? null : await ctx.db.get(id);
    const now = Date.now();
    if (request === null || request.claimSecretHash !== claimSecretHash || !isPending(request)) {
      return { status: "gone" } as const;
    }
    if (request.approvedAccountId === undefined) return { status: "pending" } as const;
    // The account is read again at claim time: one deleted since approving gets no session.
    if (await ctx.db.get(request.approvedAccountId) === null) return { status: "gone" } as const;
    const accountId = request.approvedAccountId;
    // So is the passkey that approved it, and for a phone link the session that opened it: the link ends with either.
    const maybePasskeyId = request.approvedPasskeyId ?? request.addsPasskeyAuthorizedBy;
    if (maybePasskeyId !== undefined && (await ctx.db.get(maybePasskeyId))?.accountId !== accountId) return { status: "gone" } as const;
    if (request.addsPasskeyAuthorizedBy !== undefined) {
      const opener = request.openedBySessionId === undefined ? null : await ctx.db.get(request.openedBySessionId);
      if (opener === null || opener.accountId !== accountId || opener.revokedAt !== undefined || opener.expiresAt <= now) return { status: "gone" } as const;
    }
    // Signing the device out since ended what it was approved for, though it hadn't been claimed.
    if (request.approvedAt !== undefined) {
      const asking = request.machine !== undefined
        ? await deviceWithKey(ctx.db, { accountId, publicKey: request.machine.publicKey })
        : request.previousDeviceId === undefined ? null : await ctx.db.get(request.previousDeviceId);
      if (asking?.accountId === accountId && signedOutSince(asking, request.approvedAt)) return { status: "gone" } as const;
    }
    await ctx.db.patch(request._id, { claimedAt: now });
    const deviceId = await deviceClaiming(ctx.db, { request, accountId, now });
    const { sessionId, expiresAt } = await insertAccountSession(ctx.db, {
      accountId,
      tokenHash,
      origin: "signInRequest",
      deviceId,
      ...(maybePasskeyId === undefined ? {} : { passkeyId: maybePasskeyId }),
      ...(request.addsPasskeyAuthorizedBy === undefined ? {} : { addsPasskey: { authorizedBy: request.addsPasskeyAuthorizedBy, until: now + ADD_PASSKEY_MS } }),
    });
    if (request.addsPasskeyAuthorizedBy !== undefined) {
      await recordEvent(ctx.db, {
        accountId, deviceId, at: now, event: "phoneLink", outcome: "signedIn", sessionId,
        ...(request.openedBySessionId === undefined ? {} : { decidedBySessionId: request.openedBySessionId }),
      });
    } else {
      const event = await eventOfRequest(ctx.db, { requestId: request._id, accountId });
      if (event !== null && event.deviceId === undefined) await changeEvent(ctx.db, { event, change: { deviceId } });
    }
    return { status: "approved", expiresAt } as const;
  },
});

/**
 * The device a claimed request's session belongs to. A machine's request names it by its key, and brings along the row its
 * last session had if that one is an unnamed computer. A program naming no machine but its last session (jive 0.12 or
 * older) is the device of that session, again only an unnamed computer: naming a token proves nothing of a device a key or
 * secret identifies, nor of a browser or a phone. Anything else is a device not yet known.
 */
async function deviceClaiming(db: DatabaseWriter, input: {
  readonly request: Doc<"signInRequests">;
  readonly accountId: Id<"accounts">;
  readonly now: number;
}): Promise<Id<"linkedDevices">> {
  const { request, accountId, now } = input;
  const named = request.previousDeviceId === undefined ? null : await db.get(request.previousDeviceId);
  const maybePrevious = named !== null && named.accountId === accountId && isUnnamedComputer(named) ? named : null;
  const machine = request.machine === undefined ? null : await deviceWithKey(db, { accountId, publicKey: request.machine.publicKey });
  if (machine !== null) {
    if (maybePrevious !== null) await joinDevices(db, { from: maybePrevious, into: machine });
    return machine._id;
  }
  if (maybePrevious !== null && request.machine === undefined) {
    await db.patch(maybePrevious._id, { lastSignedInAt: now });
    return maybePrevious._id;
  }
  return await insertDevice(db, {
    accountId,
    // Only jive names a last session.
    kind: isUnidentifiedMachine(request) ? "computer" : "unknown",
    trusted: false,
    firstSeenAt: now,
    lastSignedInAt: now,
    ...(request.addsPasskeyAuthorizedBy === undefined ? {} : { phoneLinkedAt: now }),
  });
}

/** A notification names a request. Only an admin session of the account it was sent to can act on it. */
async function adminRequest(db: DatabaseReader, { sessionToken, requestId }: { sessionToken: string; requestId: string }) {
  const { session, device } = await adminSession(db, sessionToken);
  const id = db.normalizeId("signInRequests", requestId);
  const request = id === null ? null : await db.get(id);
  if (request === null || request.forAccountId !== session.accountId || request.approvedAccountId !== undefined || !isPending(request)
      || request.previousDeviceId === device._id
      || (device.publicKey !== undefined && request.machine?.publicKey === device.publicKey)) {
    throw new ConvexError(UNUSABLE_SIGN_IN_REQUEST);
  }
  return { session, device, request };
}

export const approvalSubject = internalQuery({
  args: { sessionToken: v.string(), requestId: v.string() },
  returns: v.object({ deviceId: v.id("linkedDevices"), requestId: v.id("signInRequests") }),
  handler: async (ctx, args) => {
    const { device, request } = await adminRequest(ctx.db, args);
    return { deviceId: device._id, requestId: request._id };
  },
});

export const approveOptions = action({
  args: { sessionToken: v.string(), requestId: v.string() },
  returns: v.object({ options: v.any() }),
  handler: async (ctx, args): Promise<{ options: unknown }> => {
    const subject = await ctx.runQuery(internal.signInRequests.approvalSubject, args);
    return await challengeFor(ctx, { sessionToken: args.sessionToken, purpose: "approveAsSessionAdmin", ...subject });
  },
});

export const approve = action({
  args: { sessionToken: v.string(), requestId: v.string(), challenge: v.string(), response: v.any(), trustedMachineName: v.optional(v.string()) },
  returns: v.null(),
  handler: async (ctx, { sessionToken, requestId, challenge, response, trustedMachineName }): Promise<null> => {
    const subject = await ctx.runQuery(internal.signInRequests.approvalSubject, { sessionToken, requestId });
    const { passkeyId } = await authorize(ctx, { sessionToken, challenge, response, purpose: "approveAsSessionAdmin", ...subject });
    return await ctx.runMutation(internal.signInRequests.approveFromDevice, { sessionToken, ...subject, passkeyId, trustedMachineName });
  },
});

export const approveFromDevice = internalMutation({
  args: { sessionToken: v.string(), requestId: v.id("signInRequests"), deviceId: v.id("linkedDevices"), passkeyId: v.id("passkeys"), trustedMachineName: v.optional(v.string()) },
  returns: v.null(),
  handler: async (ctx, { sessionToken, requestId, deviceId, passkeyId, trustedMachineName }) => {
    const { session, device } = await adminRequest(ctx.db, { sessionToken, requestId });
    if (device._id !== deviceId || (await ctx.db.get(passkeyId))?.accountId !== session.accountId) {
      throw new ConvexError(UNUSABLE_SIGN_IN_REQUEST);
    }
    await approveSignInRequest(ctx, { requestId, accountId: session.accountId, passkeyId, sessionId: session._id, maybeTrustedMachineName: trustedMachineName });
    await ctx.db.patch(passkeyId, { lastUsedAt: Date.now() });
    await extendLiveSession(ctx.db, session);
    return null;
  },
});

/**
 * Refuses a request opened for the caller's account: the program that opened it is told at its next claim, and nobody can
 * approve it any more. One opened for no account, or for another, is refused as one that has expired is.
 */
export const refuse = mutation({
  args: { sessionToken: v.string(), requestId: v.string() },
  returns: v.null(),
  handler: async (ctx, { sessionToken, requestId }) => {
    const { session, request } = await adminRequest(ctx.db, { sessionToken, requestId });
    await extendLiveSession(ctx.db, session);
    await ctx.db.patch(request._id, { refusedAt: Date.now() });
    const event = await eventOfRequest(ctx.db, { requestId: request._id, accountId: session.accountId });
    if (event !== null) await changeEvent(ctx.db, { event, change: { outcome: "refused", decidedBySessionId: session._id } });
    return null;
  },
});

/** The public key a request was opened with; null for one with no machine key or no such request. */
export const machineKeyOf = internalQuery({
  args: { requestId: v.string() },
  returns: v.union(v.null(), v.string()),
  handler: async (ctx, { requestId }) => {
    const id = ctx.db.normalizeId("signInRequests", requestId);
    const request = id === null ? null : await ctx.db.get(id);
    return request?.machine?.publicKey ?? null;
  },
});
