import { signInCaller as caller, executableCaller, storedCaller } from "./model/signInCallers";
import { approvalRegistrations } from "./model/approvalDevices";
import { adminSession } from "./model/sessionAdmins";
import { challengeFor, authorize } from "./keychain";
import { ConvexError, v, type Infer } from "convex/values";
import { Effect, Option, Result, Struct } from "effect";
import { components, internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import {
  action,
  internalAction,
  internalMutation,
  internalQuery,
  mutation,
  query,
  type ActionCtx,
  type DatabaseReader,
  type DatabaseWriter,
} from "./_generated/server";
import { placeOfAddress } from "./model/ipLocation";
import { OPEN_SIGNATURE_WINDOW_MS, claimMessage, openMessage, verifyMachineSignature } from "./model/machineKeys";
import { machineKeyNameOf } from "./model/naming";
import { EVENTS_KEPT_MS, changeEvent, expireRequestEvents, entryOfRequest, recordEvent } from "./model/deviceEvents";
import { documentOf } from "./model/documents";
import { computerWithKey, insertDevice, isUnnamedComputer, joinDevices, signedOutSince } from "./model/linkedDevices";
import { optionalField } from "./model/optionalField";
import { deploymentKey } from "./model/sealing";
import {
  INVALID_SERVICE_RETURN_URL,
  UNLISTED_SERVICE_ORIGIN,
  registeredServiceByOrigin,
  resolveRegisteredServiceRequest,
  validateServiceReturnUrl,
} from "./model/serviceSignIn";
import { signServiceSignInToken } from "./model/serviceSignInToken";
import { extendLiveSession, insertAccountSession, isLive, isRevoked, liveSession, sealOrgMasterForSession } from "./model/sessions";
import { enqueueAccountSessionUpsert, syncCtxOf } from "./model/sessionSync";
import {
  approveSignInRequest,
  awaitsApproval,
  SIGN_IN_REQUEST_MS,
  UNUSABLE_SIGN_IN_REQUEST,
  describeMachine,
  isPending,
  isUnidentifiedMachine,
  shownIfUnanswered,
  shownJiveVersionOf,
  signInRequestNamed,
} from "./model/signInRequests";
import { CLAIM_SECRET_PREFIX, SESSION_TOKEN_PREFIX, mintSecret, sha256Hex } from "./model/tokens";
import { relyingParty } from "./model/ceremony";
import { expiredRequest } from "./schema";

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
 * address it came from); the approval page and the push show the machine and programs, the page also shows trust, and
 * only that machine can claim the session. `open` without a machine stays for the Jive app and for jive 0.12 and older.
 *
 * Nothing passes through the page to the program, and the browser's session and the program's are separate.
 * Every call is plain Convex, so a program reaches them with `ConvexHttpClient` or `POST /api/action`.
 */

const opened = v.object({
  requestId: v.string(),
  claimSecret: v.string(),
  loginUrl: v.string(),
  expiresAt: v.number(),
  /** How many phones the request was pushed to, so the program can say to approve it there. */
  approvalDevices: v.number(),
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
const storedService = v.object({ origin: v.string(), returnUrl: v.string() });
const describedService = v.object({ name: v.string(), origin: v.string(), returnUrl: v.string() });
const openedForService = v.object({
  requestId: v.string(),
  claimSecret: v.string(),
  loginUrl: v.string(),
  expiresAt: v.number(),
});

/** What a request keeps of the machine, programs or registered service that opened it, each absent from one that doesn't say. */
const openedBy = v.object({
  machine: v.optional(storedMachine),
  callers: v.optional(v.array(caller)),
  jiveVersion: v.optional(v.string()),
  ipAddress: v.optional(v.string()),
  location: v.optional(location),
  service: v.optional(storedService),
});

/** Opens a request, and answers the secrets only its opener gets. */
async function openRequest(
  ctx: ActionCtx,
  input: { readonly maybePreviousSessionToken: Option.Option<string>; readonly openedBy: Infer<typeof openedBy> },
): Promise<Infer<typeof opened>> {
  const party = await relyingParty();
  const claimSecret = mintSecret(CLAIM_SECRET_PREFIX);
  const approvalLinkSecret = mintSecret("");
  const maybePreviousHash = Option.isNone(input.maybePreviousSessionToken)
    ? Option.none()
    : Option.some(await sha256Hex(input.maybePreviousSessionToken.value));
  const { requestId, expiresAt, approvalDevices } = await ctx.runMutation(internal.signInRequests.store, {
    claimSecretHash: await sha256Hex(claimSecret),
    approvalLinkHash: await sha256Hex(approvalLinkSecret),
    ...optionalField("previousSessionTokenHash", maybePreviousHash),
    ...input.openedBy,
  });
  return { requestId, claimSecret, loginUrl: `${party.origin}/login?request=${requestId}&approval=${approvalLinkSecret}`, expiresAt, approvalDevices };
}

export const open = action({
  args: {
    /**
     * The program's last session token, expired or not, which names the account whose approval devices the
     * request is pushed to (`approvalDevices.ts`). A revoked or unknown token pushes to nobody. A handle would not
     * do: anyone knowing it could send that person approval prompts, and one mistaken tap would hand them a session.
     */
    previousSessionToken: v.optional(v.string()),
  },
  returns: opened,
  handler: async (ctx, args): Promise<Infer<typeof opened>> =>
    await openRequest(ctx, { maybePreviousSessionToken: Option.fromUndefinedOr(args.previousSessionToken), openedBy: {} }),
});

/**
 * Opens a sign-in request for a registered `*.jive.sh` service (`model/serviceSignIn.ts`). Refuses any unlisted origin
 * or return address off that service's registered origin. Claiming with `claimForService` yields a short-lived signed
 * ES256 JWT and never opens a user session.
 */
export const openForService = action({
  args: {
    origin: v.string(),
    returnUrl: v.string(),
  },
  returns: openedForService,
  handler: async (ctx, args): Promise<Infer<typeof openedForService>> => {
    const registered = Option.getOrThrowWith(registeredServiceByOrigin(args.origin), () => new ConvexError(UNLISTED_SERVICE_ORIGIN));
    const validatedReturnUrl = Option.getOrThrowWith(
      validateServiceReturnUrl(args.returnUrl, registered.origin),
      () => new ConvexError(INVALID_SERVICE_RETURN_URL),
    );
    const { requestId, claimSecret, loginUrl, expiresAt } = await openRequest(ctx, {
      maybePreviousSessionToken: Option.none(),
      openedBy: { service: { origin: registered.origin, returnUrl: validatedReturnUrl } },
    });
    return { requestId, claimSecret, loginUrl, expiresAt };
  },
});

export const store = internalMutation({
  args: {
    claimSecretHash: v.string(),
    approvalLinkHash: v.optional(v.string()),
    previousSessionTokenHash: v.optional(v.string()),
    ...openedBy.fields,
  },
  returns: v.object({ requestId: v.string(), expiresAt: v.number(), approvalDevices: v.number() }),
  handler: async (ctx, args) => {
    const expiresAt = Date.now() + SIGN_IN_REQUEST_MS;
    const maybePrevious = await previousSessionOf(ctx.db, Option.fromUndefinedOr(args.previousSessionTokenHash));
    const kept = Struct.omit(args, ["previousSessionTokenHash"]);
    const id = await ctx.db.insert("signInRequests", {
      ...kept,
      expiresAt,
      ...Option.match(maybePrevious, {
        onNone: () => ({}),
        onSome: ({ accountId, createdAt, ...session }) => ({
          forAccountId: accountId,
          previousSignInAt: createdAt,
          ...optionalField("previousDeviceId", Option.fromUndefinedOr(session.deviceId)),
        }),
      }),
    });
    // Anyone may open a request, so each is deleted when it expires. An unclaimed one granted nothing.
    await ctx.scheduler.runAt(expiresAt, internal.signInRequests.deleteRequest, { id });
    if (Option.isNone(maybePrevious)) return { requestId: id, expiresAt, approvalDevices: 0 };
    const { accountId } = maybePrevious.value;
    const maybeAsking = await deviceAsking(ctx.db, { previous: maybePrevious.value, maybeMachine: Option.fromUndefinedOr(kept.machine) });
    await recordEvent(ctx.db, {
      accountId,
      at: Date.now(),
      event: "request",
      outcome: "pending",
      requestId: id,
      ...optionalField(
        "deviceId",
        Option.map(maybeAsking, ({ _id }) => _id),
      ),
      ...Struct.pick(kept, ["callers", "ipAddress", "location"]),
    });
    const devices = await approvalRegistrations(ctx.db, accountId);
    if (devices.length > 0) {
      await ctx.scheduler.runAfter(0, internal.approvalDevices.pushSignInRequest, { accountId, requestId: id, expiresAt });
    }
    return { requestId: id, expiresAt, approvalDevices: devices.length };
  },
});

/**
 * The device a request comes from; none while that isn't known. Whoever holds a session's token can name it as their last
 * one, so it says which device asks only when the token is all that device has. A machine's key says it, once the account
 * has let that machine in.
 */
async function deviceAsking(
  db: DatabaseReader,
  input: {
    readonly previous: Doc<"sessions">;
    readonly maybeMachine: Option.Option<Infer<typeof storedMachine>>;
  },
): Promise<Option.Option<Doc<"linkedDevices">>> {
  const { previous, maybeMachine } = input;
  return Option.isSome(maybeMachine)
    ? await computerWithKey(db, { accountId: previous.accountId, publicKey: maybeMachine.value.publicKey })
    : Option.filter(await documentOf(db, Option.fromUndefinedOr(previous.deviceId)), isUnnamedComputer);
}

/** The session a token was issued to, expired or not; none when it is unknown, was revoked, its device was signed out since, or the passkey that opened it was removed. */
async function previousSessionOf(db: DatabaseReader, maybeTokenHash: Option.Option<string>): Promise<Option.Option<Doc<"sessions">>> {
  if (Option.isNone(maybeTokenHash)) return Option.none();
  const maybeSession = Option.fromNullOr(
    await db
      .query("sessions")
      .withIndex("by_token_hash", (q) => q.eq("tokenHash", maybeTokenHash.value))
      .unique(),
  );
  if (Option.isNone(maybeSession)) return Option.none();
  const session = maybeSession.value;
  const maybeDevice = await documentOf(db, Option.fromUndefinedOr(session.deviceId));
  const maybePasskeyId = Option.fromUndefinedOr(session.passkeyId);
  const isPasskeyGone = Option.isSome(maybePasskeyId) && Option.isNone(await documentOf(db, maybePasskeyId));
  const isSignedOut = isRevoked(session) || Option.exists(maybeDevice, (device) => signedOutSince(device, session.createdAt));
  return isPasskeyGone || isSignedOut ? Option.none() : maybeSession;
}

export const deleteRequest = internalMutation({
  args: { id: v.id("signInRequests") },
  returns: v.null(),
  handler: async (ctx, { id }) => {
    const maybeRequest = Option.fromNullOr(await ctx.db.get(id));
    const maybeShown = Option.isNone(maybeRequest) ? Option.none() : await shownIfUnanswered(ctx.db, maybeRequest.value);
    if (Option.isSome(maybeRequest)) await ctx.db.delete(id);
    await expireRequestEvents(ctx.db, { requestId: id, maybeShown });
  },
});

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
  handler: async (ctx, { machine: opener, signedAt, signature, callers, ...said }) => {
    if (Math.abs(Date.now() - signedAt) > OPEN_SIGNATURE_WINDOW_MS) {
      return { status: "refused", reason: "the machine's clock is more than 5 minutes from Jive's; set the clock right and try again" } as const;
    }
    if (!(await verifyMachineSignature({ publicKey: opener.publicKey, message: openMessage({ publicKey: opener.publicKey, signedAt }), signature }))) {
      return { status: "refused", reason: "the request was not signed by the machine key it names" } as const;
    }
    const maybeIpAddress = Option.fromUndefinedOr(said.ipAddress);
    const maybeLocation = Option.isNone(maybeIpAddress) ? Option.none() : await placeOfAddress(maybeIpAddress.value);
    const request = await openRequest(ctx, {
      maybePreviousSessionToken: Option.fromUndefinedOr(said.previousSessionToken),
      openedBy: {
        machine: {
          publicKey: opener.publicKey,
          osName: opener.osName.trim().slice(0, 80),
          keyStorage: opener.keyStorage,
          keyName: await machineKeyNameOf(opener.publicKey),
        },
        callers: callers.slice(0, MAX_CALLERS).map(storedCaller),
        ...optionalField(
          "jiveVersion",
          Option.map(Option.fromUndefinedOr(said.jiveVersion), (jiveVersion) => jiveVersion.slice(0, 40)),
        ),
        ...optionalField("ipAddress", maybeIpAddress),
        ...optionalField("location", maybeLocation),
      },
    });
    return { status: "opened", request } as const;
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

/** The pending request of that id, for whoever proves its claim secret. */
const claimableRequest = async (
  db: DatabaseReader,
  input: { readonly requestId: string; readonly claimSecretHash: string },
): Promise<Option.Option<Doc<"signInRequests">>> =>
  Option.filter(await signInRequestNamed(db, input.requestId), (request) => request.claimSecretHash === input.claimSecretHash && isPending(request));

/** The programs a request names, as they are shown and kept. */
const callersOf = (request: Pick<Doc<"signInRequests">, "callers">) => Option.getOrElse(Option.fromUndefinedOr(request.callers), () => []);

export const appendCaller = internalMutation({
  args: { requestId: v.string(), claimSecretHash: v.string(), caller },
  returns: v.union(v.literal("added"), v.literal("gone")),
  handler: async (ctx, { requestId, claimSecretHash, caller: joining }) => {
    const maybeRequest = await claimableRequest(ctx.db, { requestId, claimSecretHash });
    if (Option.isNone(maybeRequest) || Option.isSome(Option.fromUndefinedOr(maybeRequest.value.service))) return "gone";
    const request = maybeRequest.value;
    const callers = callersOf(request).map(storedCaller);
    if (callers.length < MAX_CALLERS) {
      const joined = { callers: [...callers, joining] };
      await ctx.db.patch(request._id, joined);
      const maybeAccountId = Option.fromUndefinedOr(request.forAccountId);
      const maybeEntry = Option.isNone(maybeAccountId)
        ? Option.none()
        : await entryOfRequest(ctx.db, { requestId: request._id, accountId: maybeAccountId.value });
      if (Option.isSome(maybeEntry)) await ctx.db.patch(maybeEntry.value._id, joined);
    }
    return "added";
  },
});

/** Whether the request the login page names is still pending; null when it is unknown, expired or claimed. */
export const describe = query({
  args: { requestId: v.string() },
  returns: v.union(
    v.null(),
    v.object({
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
      /**
       * Present for a request opened by a registered `*.jive.sh` service (`openForService`): the server-verified
       * service name, its registered origin, and the validated return address on that origin.
       */
      service: v.optional(describedService),
    }),
  ),
  handler: async (ctx, { requestId }) => {
    const maybeRequest = Option.filter(await signInRequestNamed(ctx.db, requestId), isPending);
    if (Option.isNone(maybeRequest)) return;
    const request = maybeRequest.value;
    const maybeStoredService = Option.fromUndefinedOr(request.service);
    const maybeService = Option.flatMap(maybeStoredService, (service) => resolveRegisteredServiceRequest(service));
    if (Option.isSome(maybeStoredService) && Option.isNone(maybeService)) return;
    const maybeOpener = Option.fromUndefinedOr(request.machine);
    const maybeMachine = Option.isNone(maybeOpener)
      ? Option.none()
      : Option.some(await describeMachine(ctx.db, { maybeAccountId: Option.fromUndefinedOr(request.forAccountId), machine: maybeOpener.value }));
    return {
      status: awaitsApproval(request) ? "pending" : "approved",
      ...optionalField("machine", maybeMachine),
      callers: callersOf(request).map(executableCaller),
      requestedAt: request._creationTime,
      ...optionalField("jiveVersion", shownJiveVersionOf(request)),
      ...Struct.pick(request, ["ipAddress", "location"]),
      ...(isUnidentifiedMachine(request) ? { unidentifiedMachine: Struct.pick(request, ["previousSignInAt"]) } : {}),
      ...optionalField("service", maybeService),
    } as const;
  },
});

/**
 * What the approval page showed of a request that expired unanswered, for the account it asked, for as long as that
 * account's history keeps it. Only a live session of that account reads it. Everything else is answered null alike: no such
 * request, another account's, one still waiting, one approved, refused or claimed, and a session that is unknown or ended.
 * It reads the history alone, since the request is deleted as it expires, so nothing it answers can approve or claim one.
 */
export const describeExpired = query({
  args: { sessionToken: v.string(), requestId: v.string() },
  returns: v.union(
    v.null(),
    v.object({
      callers: v.array(v.object({ programs: v.array(v.string()) })),
      requestedAt: v.number(),
      ipAddress: v.optional(v.string()),
      location: v.optional(location),
      ...expiredRequest.fields,
      /** Present as in `describe`, for a request that named no machine. */
      unidentifiedMachine: v.optional(v.object({})),
    }),
  ),
  handler: async (ctx, { sessionToken, requestId }) => {
    const maybeSession = await liveSession(ctx.db, sessionToken);
    const maybeId = Option.fromNullOr(ctx.db.normalizeId("signInRequests", requestId));
    if (Option.isNone(maybeSession) || Option.isNone(maybeId)) return;
    const { accountId } = maybeSession.value;
    const maybeEntry = await entryOfRequest(ctx.db, { requestId: maybeId.value, accountId });
    const maybeExpired = Option.filter(maybeEntry, ({ outcome, at }) => outcome === "expired" && at > Date.now() - EVENTS_KEPT_MS);
    const maybeShown = Option.flatMapNullishOr(maybeExpired, (entry) => entry.expiredRequest);
    if (Option.isNone(maybeExpired) || Option.isNone(maybeShown)) return;
    const entry = maybeExpired.value;
    const shown = maybeShown.value;
    return {
      callers: callersOf(entry).map(executableCaller),
      requestedAt: entry.at,
      ...Struct.pick(entry, ["ipAddress", "location"]),
      ...shown,
      ...(Option.isNone(Option.fromUndefinedOr(shown.machine)) ? { unidentifiedMachine: {} } : {}),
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
  handler: async (ctx, { requestId, claimSecret, ...proof }) => {
    const maybeMachineKey = Option.fromNullOr(await ctx.runQuery(internal.signInRequests.machineKeyOf, { requestId }));
    if (Option.isSome(maybeMachineKey)) {
      const maybeSignature = Option.fromUndefinedOr(proof.signature);
      const isProven =
        Option.isSome(maybeSignature) &&
        (await verifyMachineSignature({ publicKey: maybeMachineKey.value, message: claimMessage(requestId), signature: maybeSignature.value }));
      if (!isProven) return { status: "gone" } as const;
    }
    const sessionToken = mintSecret(SESSION_TOKEN_PREFIX);
    const maybeSealed = await sealOrgMasterForSession(sessionToken);
    const outcome = await ctx.runMutation(internal.signInRequests.claimWithToken, {
      requestId,
      claimSecretHash: await sha256Hex(claimSecret),
      tokenHash: await sha256Hex(sessionToken),
      ...Option.match(maybeSealed, {
        onNone: () => ({}),
        onSome: ({ sealed, keyVersion }) => ({ sealedOrgMaster: sealed, orgMasterKeyVersion: keyVersion }),
      }),
    });
    return outcome.status === "approved" ? ({ status: "approved", sessionToken, expiresAt: outcome.expiresAt } as const) : outcome;
  },
});

/** How long the session a phone link opened may add its passkey: as long as the link itself could be claimed. */
const ADD_PASSKEY_MS = SIGN_IN_REQUEST_MS;

/** Whether the request was approved on a device signed out since, which ended what it was approved for, though it hadn't been claimed. */
async function isApprovalUndone(db: DatabaseReader, request: Doc<"signInRequests">, accountId: Id<"accounts">): Promise<boolean> {
  const maybeApprovedAt = Option.fromUndefinedOr(request.approvedAt);
  if (Option.isNone(maybeApprovedAt)) return false;
  const maybeMachine = Option.fromUndefinedOr(request.machine);
  const maybeAsking = Option.isSome(maybeMachine)
    ? await computerWithKey(db, { accountId, publicKey: maybeMachine.value.publicKey })
    : await documentOf(db, Option.fromUndefinedOr(request.previousDeviceId));
  return Option.exists(maybeAsking, (asking) => asking.accountId === accountId && signedOutSince(asking, maybeApprovedAt.value));
}

/** Marks the request claimed and opens the program's session in one transaction, so a request yields one session. */
export const claimWithToken = internalMutation({
  args: {
    requestId: v.string(),
    claimSecretHash: v.string(),
    tokenHash: v.string(),
    sealedOrgMaster: v.optional(v.string()),
    orgMasterKeyVersion: v.optional(v.number()),
  },
  returns: v.union(
    v.object({ status: v.literal("pending") }),
    v.object({ status: v.literal("approved"), expiresAt: v.number() }),
    v.object({ status: v.literal("gone") }),
  ),
  handler: async (ctx, { requestId, claimSecretHash, tokenHash, ...asked }) => {
    const gone = { status: "gone" } as const;
    const maybeRequest = await claimableRequest(ctx.db, { requestId, claimSecretHash });
    const now = Date.now();
    if (Option.isNone(maybeRequest)) return gone;
    const request = maybeRequest.value;
    // A registered service's sign-in request never yields a user session; services claim a signed proof via `claimForService`.
    if (Option.isSome(Option.fromUndefinedOr(request.service))) return gone;
    const maybeApprovedAccountId = Option.fromUndefinedOr(request.approvedAccountId);
    if (Option.isNone(maybeApprovedAccountId)) return { status: "pending" } as const;
    const accountId = maybeApprovedAccountId.value;
    // The account is read again at claim time: one deleted since approving gets no session.
    if (Option.isNone(Option.fromNullOr(await ctx.db.get(accountId)))) return gone;
    // So is the passkey that approved it, and for a phone link the session that opened it: the link ends with either.
    const maybeLinkPasskeyId = Option.fromUndefinedOr(request.addsPasskeyAuthorizedBy);
    const maybePasskeyId = Option.orElse(Option.fromUndefinedOr(request.approvedPasskeyId), () => maybeLinkPasskeyId);
    if (Option.isSome(maybePasskeyId) && !Option.exists(await documentOf(ctx.db, maybePasskeyId), (passkey) => passkey.accountId === accountId)) return gone;
    if (Option.isSome(maybeLinkPasskeyId)) {
      const maybeOpener = await documentOf(ctx.db, Option.fromUndefinedOr(request.openedBySessionId));
      if (!Option.exists(maybeOpener, (opener) => opener.accountId === accountId && isLive(opener))) return gone;
    }
    if (await isApprovalUndone(ctx.db, request, accountId)) return gone;
    await ctx.db.patch(request._id, { claimedAt: now });
    const deviceId = await deviceClaiming(ctx.db, { request, accountId, now });
    const { sessionId, expiresAt } = await insertAccountSession(ctx.db, {
      accountId,
      tokenHash,
      origin: "signInRequest",
      deviceId,
      maybePasskeyId,
      maybeAddsPasskey: Option.map(maybeLinkPasskeyId, (authorizedBy) => ({ authorizedBy, until: now + ADD_PASSKEY_MS })),
      maybeSealedOrgMaster: Option.map(
        Option.all({ sealed: Option.fromUndefinedOr(asked.sealedOrgMaster), keyVersion: Option.fromUndefinedOr(asked.orgMasterKeyVersion) }),
        ({ sealed, keyVersion }) => ({ sealed, keyVersion }),
      ),
    });
    await enqueueAccountSessionUpsert(syncCtxOf(ctx), { accountId, sessionId });
    if (Option.isSome(maybeLinkPasskeyId)) {
      await recordEvent(ctx.db, {
        accountId,
        deviceId,
        at: now,
        event: "phoneLink",
        outcome: "signedIn",
        sessionId,
        ...optionalField("decidedBySessionId", Option.fromUndefinedOr(request.openedBySessionId)),
      });
    } else {
      const maybeEntry = Option.filter(await entryOfRequest(ctx.db, { requestId: request._id, accountId }), (entry) =>
        Option.isNone(Option.fromUndefinedOr(entry.deviceId)),
      );
      if (Option.isSome(maybeEntry)) await changeEvent(ctx.db, { ...maybeEntry.value, deviceId });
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
async function deviceClaiming(
  db: DatabaseWriter,
  input: {
    readonly request: Doc<"signInRequests">;
    readonly accountId: Id<"accounts">;
    readonly now: number;
  },
): Promise<Id<"linkedDevices">> {
  const { request, accountId, now } = input;
  const maybePrevious = Option.filter(
    await documentOf(db, Option.fromUndefinedOr(request.previousDeviceId)),
    (device) => device.accountId === accountId && isUnnamedComputer(device),
  );
  const maybeOpener = Option.fromUndefinedOr(request.machine);
  const maybeMachine = Option.isNone(maybeOpener) ? Option.none() : await computerWithKey(db, { accountId, publicKey: maybeOpener.value.publicKey });
  if (Option.isSome(maybeMachine)) {
    if (Option.isSome(maybePrevious)) await joinDevices(db, { from: maybePrevious.value, into: maybeMachine.value });
    return maybeMachine.value._id;
  }
  if (Option.isSome(maybePrevious) && Option.isNone(maybeOpener)) {
    await db.patch(maybePrevious.value._id, { lastSignedInAt: now });
    return maybePrevious.value._id;
  }
  return await insertDevice(db, {
    accountId,
    // Only jive names a last session.
    kind: isUnidentifiedMachine(request) ? "computer" : "unknown",
    trusted: false,
    firstSeenAt: now,
    lastSignedInAt: now,
    ...optionalField("phoneLinkedAt", Option.as(Option.fromUndefinedOr(request.addsPasskeyAuthorizedBy), now)),
  });
}

/** A notification names a request. Only an admin session of the account it was sent to can act on it, and never on the device's own. */
async function adminRequest(db: DatabaseReader, { sessionToken, requestId }: { sessionToken: string; requestId: string }) {
  const { session, device } = await adminSession(db, sessionToken);
  const isOwn = (request: Doc<"signInRequests">) =>
    Option.contains(Option.fromUndefinedOr(request.previousDeviceId), device._id) ||
    Option.exists(Option.fromUndefinedOr(device.publicKey), (publicKey) =>
      Option.exists(Option.fromUndefinedOr(request.machine), (opener) => opener.publicKey === publicKey),
    );
  const maybeRequest = Option.filter(
    await signInRequestNamed(db, requestId),
    (request) => Option.contains(Option.fromUndefinedOr(request.forAccountId), session.accountId) && awaitsApproval(request) && !isOwn(request),
  );
  const request = Option.getOrThrowWith(maybeRequest, () => new ConvexError(UNUSABLE_SIGN_IN_REQUEST));
  return { session, device, request };
}

const subject = v.object({ deviceId: v.id("linkedDevices"), requestId: v.id("signInRequests") });

export const approvalSubject = internalQuery({
  args: { sessionToken: v.string(), requestId: v.string() },
  returns: subject,
  handler: async (ctx, args) => {
    const { device, request } = await adminRequest(ctx.db, args);
    return { deviceId: device._id, requestId: request._id };
  },
});

export const approveOptions = action({
  args: { sessionToken: v.string(), requestId: v.string() },
  returns: v.object({ options: v.any() }),
  handler: async (ctx, args): Promise<{ options: unknown }> => {
    const asked: Infer<typeof subject> = await ctx.runQuery(internal.signInRequests.approvalSubject, args);
    return await challengeFor(ctx, { sessionToken: args.sessionToken, change: { purpose: "approveAsSessionAdmin", ...asked } });
  },
});

export const approve = action({
  args: { sessionToken: v.string(), requestId: v.string(), challenge: v.string(), response: v.any(), trustedMachineName: v.optional(v.string()) },
  returns: v.null(),
  handler: async (ctx, { sessionToken, requestId, challenge, response, ...trust }) => {
    const asked: Infer<typeof subject> = await ctx.runQuery(internal.signInRequests.approvalSubject, { sessionToken, requestId });
    const { passkeyId } = await authorize(ctx, { sessionToken, change: { purpose: "approveAsSessionAdmin", ...asked }, challenge, response });
    await ctx.runMutation(internal.signInRequests.approveFromDevice, { sessionToken, ...asked, passkeyId, ...trust });
  },
});

export const approveFromDevice = internalMutation({
  args: {
    sessionToken: v.string(),
    requestId: v.id("signInRequests"),
    deviceId: v.id("linkedDevices"),
    passkeyId: v.id("passkeys"),
    trustedMachineName: v.optional(v.string()),
  },
  returns: v.null(),
  handler: async (ctx, { sessionToken, requestId, deviceId, passkeyId, ...trust }) => {
    const { session, device } = await adminRequest(ctx.db, { sessionToken, requestId });
    const isPasskeyOfAccount = Option.exists(Option.fromNullOr(await ctx.db.get(passkeyId)), (passkey) => passkey.accountId === session.accountId);
    if (device._id !== deviceId || !isPasskeyOfAccount) throw new ConvexError(UNUSABLE_SIGN_IN_REQUEST);
    await approveSignInRequest(ctx, {
      requestId,
      maybeApprovalLinkHash: Option.none(),
      accountId: session.accountId,
      passkeyId,
      sessionId: session._id,
      maybeTrustedMachineName: Option.fromUndefinedOr(trust.trustedMachineName),
    });
    await ctx.db.patch(passkeyId, { lastUsedAt: Date.now() });
    await extendLiveSession(ctx.db, session, { maybeScheduler: Option.some(ctx.scheduler), maybeSessionToken: Option.some(sessionToken) });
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
    await extendLiveSession(ctx.db, session, { maybeScheduler: Option.some(ctx.scheduler), maybeSessionToken: Option.some(sessionToken) });
    await ctx.db.patch(request._id, { refusedAt: Date.now() });
    const maybeEntry = await entryOfRequest(ctx.db, { requestId: request._id, accountId: session.accountId });
    if (Option.isSome(maybeEntry)) await changeEvent(ctx.db, { ...maybeEntry.value, outcome: "refused", decidedBySessionId: session._id });
  },
});

/** The public key a request was opened with; null for one with no machine key or no such request. */
export const machineKeyOf = internalQuery({
  args: { requestId: v.string() },
  returns: v.union(v.null(), v.string()),
  handler: async (ctx, { requestId }) => {
    const maybeOpener = Option.flatMapNullishOr(await signInRequestNamed(ctx.db, requestId), (request) => request.machine);
    return Option.match(maybeOpener, { onNone: () => {}, onSome: ({ publicKey }) => publicKey });
  },
});

const serviceClaimStateAnswer = v.union(
  v.object({ status: v.literal("pending") }),
  v.object({ status: v.literal("ready"), accountId: v.id("accounts"), serviceOrigin: v.string() }),
  v.object({ status: v.literal("gone") }),
);

/** Checks whether a service sign-in request is ready to mint a signed proof token without creating a signing key first. */
export const serviceClaimState = internalQuery({
  args: { requestId: v.string(), claimSecretHash: v.string() },
  returns: serviceClaimStateAnswer,
  handler: async (ctx, { requestId, claimSecretHash }) => {
    const gone = { status: "gone" } as const;
    const maybeRequest = await claimableRequest(ctx.db, { requestId, claimSecretHash });
    if (Option.isNone(maybeRequest)) return gone;
    const request = maybeRequest.value;
    const maybeService = Option.flatMap(Option.fromUndefinedOr(request.service), (service) => resolveRegisteredServiceRequest(service));
    if (Option.isNone(maybeService)) return gone;
    const maybeApprovedAccountId = Option.fromUndefinedOr(request.approvedAccountId);
    if (Option.isNone(maybeApprovedAccountId)) return { status: "pending" } as const;
    const accountId = maybeApprovedAccountId.value;
    if (Option.isNone(Option.fromNullOr(await ctx.db.get(accountId)))) return gone;
    if (!Option.exists(await documentOf(ctx.db, Option.fromUndefinedOr(request.approvedPasskeyId)), (passkey) => passkey.accountId === accountId)) return gone;
    return { status: "ready", accountId, serviceOrigin: maybeService.value.origin } as const;
  },
});

const serviceClaimCommitAnswer = v.union(v.object({ status: v.literal("claimed") }), v.object({ status: v.literal("gone") }));

/**
 * Atomically marks an approved service sign-in request claimed once. Creates no user session and no linked device;
 * `claimForService` returns the signed ES256 proof token only when this commit answers `claimed`.
 */
export const claimServiceRequest = internalMutation({
  args: {
    requestId: v.string(),
    claimSecretHash: v.string(),
    expectedAccountId: v.id("accounts"),
    expectedServiceOrigin: v.string(),
  },
  returns: serviceClaimCommitAnswer,
  handler: async (ctx, { requestId, claimSecretHash, expectedAccountId, expectedServiceOrigin }) => {
    const gone = { status: "gone" } as const;
    const maybeRequest = await claimableRequest(ctx.db, { requestId, claimSecretHash });
    if (Option.isNone(maybeRequest)) return gone;
    const request = maybeRequest.value;
    const maybeService = Option.flatMap(Option.fromUndefinedOr(request.service), (service) => resolveRegisteredServiceRequest(service));
    if (Option.isNone(maybeService) || maybeService.value.origin !== expectedServiceOrigin) return gone;
    if (!Option.contains(Option.fromUndefinedOr(request.approvedAccountId), expectedAccountId)) return gone;
    if (Option.isNone(Option.fromNullOr(await ctx.db.get(expectedAccountId)))) return gone;
    if (!Option.exists(await documentOf(ctx.db, Option.fromUndefinedOr(request.approvedPasskeyId)), (passkey) => passkey.accountId === expectedAccountId)) {
      return gone;
    }
    await ctx.db.patch(request._id, { claimedAt: Date.now() });
    return { status: "claimed" } as const;
  },
});

const serviceClaimAnswer = v.union(
  v.object({ status: v.literal("pending") }),
  v.object({ status: v.literal("approved"), token: v.string(), expiresAt: v.number() }),
  v.object({ status: v.literal("gone") }),
);

/**
 * Claims an approved service sign-in request once, answering with a short-lived ES256 JWT naming the registered
 * service as `aud` and the stable immutable account id as `sub`, verifiable with `GET /.well-known/jwks.json`.
 * Never opens or returns a user session.
 */
export const claimForService = action({
  args: {
    requestId: v.string(),
    claimSecret: v.string(),
  },
  returns: serviceClaimAnswer,
  handler: async (ctx, { requestId, claimSecret }): Promise<Infer<typeof serviceClaimAnswer>> => {
    const claimSecretHash = await sha256Hex(claimSecret);
    const state: Infer<typeof serviceClaimStateAnswer> = await ctx.runQuery(internal.signInRequests.serviceClaimState, {
      requestId,
      claimSecretHash,
    });
    if (state.status !== "ready") return state;
    const signed = await Effect.runPromise(
      Effect.result(
        Effect.gen(function* () {
          const signingKey = yield* Effect.tryPromise(() => ctx.runAction(components.accountKeys.accessTokenSigningKey.ensure, {}));
          const sealingKey = yield* deploymentKey();
          const token = yield* signServiceSignInToken({
            signingKey,
            sealingKey,
            audience: state.serviceOrigin,
            account: state.accountId,
            now: Date.now(),
          });
          return { token, signingKey };
        }),
      ),
    );
    if (Result.isFailure(signed)) throw new ConvexError("Sign-in proof token could not be issued.");
    const { token, signingKey } = signed.success;
    const maybeLatestKey = Option.fromNullOr(await ctx.runQuery(components.accountKeys.accessTokenSigningKey.active, {}));
    const isSameKey = Option.exists(maybeLatestKey, ({ keyId, sealed }) => keyId === signingKey.keyId && sealed === signingKey.sealed);
    if (!isSameKey) throw new ConvexError("Sign-in proof token could not be issued.");
    const committed: Infer<typeof serviceClaimCommitAnswer> = await ctx.runMutation(internal.signInRequests.claimServiceRequest, {
      requestId,
      claimSecretHash,
      expectedAccountId: state.accountId,
      expectedServiceOrigin: state.serviceOrigin,
    });
    if (committed.status !== "claimed") return { status: "gone" } as const;
    return { status: "approved", token: token.token, expiresAt: token.expiresAt } as const;
  },
});
