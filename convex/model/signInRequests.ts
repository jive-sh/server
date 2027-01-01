import { executableCaller, storedCaller } from "./signInCallers";
import { ConvexError } from "convex/values";
import { Array as Arr, Option, Struct, pipe } from "effect";
import type { Doc, Id } from "../_generated/dataModel";
import type { DatabaseReader, DatabaseWriter, MutationCtx } from "../_generated/server";
import type { CoarseLocation } from "./ipLocation";
import { changeEvent, entryOfRequest, recordEvent, type ExpiredRequest } from "./deviceEvents";
import { documentOf } from "./documents";
import { computerWithKey, insertDevice, shownNameOf } from "./linkedDevices";
import { nicknameOf } from "./machines";
import { optionalField } from "./optionalField";
import { resolveRegisteredServiceRequest } from "./serviceSignIn";

/** How long a program's sign-in request can be approved and claimed. */
export const SIGN_IN_REQUEST_MS = 10 * 60 * 1000;

export const UNUSABLE_SIGN_IN_REQUEST = "This sign-in request has expired or was already used. Start again from the program that opened it.";

/** The request a caller names by its id as text; none for text that is no request's id, and for one deleted since. */
export const signInRequestNamed = (db: DatabaseReader, requestId: string): Promise<Option.Option<Doc<"signInRequests">>> =>
  documentOf(db, Option.fromNullOr(db.normalizeId("signInRequests", requestId)));

/** Whether a request can still end in a session: not claimed, refused or expired. */
export const isPending = (request: Doc<"signInRequests">): boolean =>
  Option.isNone(Option.fromUndefinedOr(request.claimedAt)) && Option.isNone(Option.fromUndefinedOr(request.refusedAt)) && request.expiresAt > Date.now();

/** Whether a pending request waits for its first approval. */
export const awaitsApproval = (request: Doc<"signInRequests">): boolean =>
  Option.isNone(Option.fromUndefinedOr(request.approvedAccountId)) && isPending(request);

/**
 * Approves a pending request for the account that just proved a passkey, inside the same transaction that opens
 * the person's session, so a failed approval leaves no session behind.
 */
export async function approveSignInRequest(
  ctx: MutationCtx,
  input: {
    readonly requestId: string;
    /** Present for direct-link approval. Session-admin approval has already been checked in this transaction. */
    readonly maybeApprovalLinkHash: Option.Option<string>;
    readonly accountId: Id<"accounts">;
    /** The passkey that approves it, and the session its ceremony opened. */
    readonly passkeyId: Id<"passkeys">;
    readonly sessionId: Id<"sessions">;
    /** The name the person gave the machine when ticking "Trust this machine"; none when they left it unticked. */
    readonly maybeTrustedMachineName: Option.Option<string>;
  },
): Promise<{ readonly maybeReturnUrl: Option.Option<string> }> {
  const request = pipe(
    await signInRequestNamed(ctx.db, input.requestId),
    Option.filter(awaitsApproval),
    Option.filter(
      (named) =>
        Option.isNone(input.maybeApprovalLinkHash) || Option.contains(Option.fromUndefinedOr(named.approvalLinkHash), input.maybeApprovalLinkHash.value),
    ),
    Option.getOrThrowWith(() => new ConvexError(UNUSABLE_SIGN_IN_REQUEST)),
  );
  const maybeStoredService = Option.fromUndefinedOr(request.service);
  const maybeService = Option.flatMap(maybeStoredService, (service) => resolveRegisteredServiceRequest(service));
  if (Option.isSome(maybeStoredService) && Option.isNone(maybeService)) throw new ConvexError(UNUSABLE_SIGN_IN_REQUEST);
  await ctx.db.replace(request._id, {
    ...Struct.omit(request, ["approvalLinkHash"]),
    approvedAccountId: input.accountId,
    approvedPasskeyId: input.passkeyId,
    approvedAt: Date.now(),
  });
  const maybeMachine = Option.fromUndefinedOr(request.machine);
  const maybeDeviceId = Option.isNone(maybeMachine)
    ? Option.none()
    : Option.some(
        await recordApprovedMachine(ctx.db, {
          accountId: input.accountId,
          machine: maybeMachine.value,
          maybeIpAddress: Option.fromUndefinedOr(request.ipAddress),
          maybeLocation: Option.fromUndefinedOr(request.location),
          maybeTrustedMachineName: input.maybeTrustedMachineName,
        }),
      );
  const decision = { outcome: "approved" as const, decidedBySessionId: input.sessionId, ...optionalField("deviceId", maybeDeviceId) };
  const maybeEntry = await entryOfRequest(ctx.db, { requestId: request._id, accountId: input.accountId });
  if (Option.isSome(maybeEntry)) await changeEvent(ctx.db, { ...maybeEntry.value, ...decision });
  else {
    await recordEvent(ctx.db, {
      accountId: input.accountId,
      at: request._creationTime,
      event: "request",
      requestId: request._id,
      ...optionalField(
        "callers",
        Option.map(Option.fromUndefinedOr(request.callers), (callers) => callers.map(storedCaller)),
      ),
      ...Struct.pick(request, ["ipAddress", "location"]),
      ...decision,
    });
  }
  return { maybeReturnUrl: Option.map(maybeService, ({ returnUrl }) => returnUrl) };
}

/**
 * Adds the machine to the account's linked devices, or updates it: ticking "Trust this machine" trusts it under the name
 * given; leaving it unticked keeps whatever the account already set, so one approval never untrusts a machine. Each
 * approval also records the OS name and the rough location of this request, which the account's device list shows
 * (`linkedDevices:list`); a request whose address could not be placed clears the location, so it never shows a stale one.
 */
async function recordApprovedMachine(
  db: DatabaseWriter,
  input: {
    readonly accountId: Id<"accounts">;
    readonly machine: { readonly publicKey: string; readonly osName: string; readonly keyStorage: string };
    readonly maybeIpAddress: Option.Option<string>;
    readonly maybeLocation: Option.Option<CoarseLocation>;
    readonly maybeTrustedMachineName: Option.Option<string>;
  },
): Promise<Id<"linkedDevices">> {
  const { accountId, machine } = input;
  const now = Date.now();
  const seen = {
    keyStorage: machine.keyStorage,
    osName: machine.osName,
    lastSignedInAt: now,
    ...Option.match(input.maybeTrustedMachineName, {
      onNone: () => ({}),
      onSome: (typed) => ({ nickname: nicknameOf({ typed, fallback: machine.osName }), trusted: true }),
    }),
    ...optionalField("lastIpAddress", input.maybeIpAddress),
    ...optionalField("lastLocation", input.maybeLocation),
  };
  const maybeKnown = await computerWithKey(db, { accountId, publicKey: machine.publicKey });
  if (Option.isNone(maybeKnown)) {
    return await insertDevice(db, { accountId, kind: "computer", publicKey: machine.publicKey, trusted: false, firstSeenAt: now, ...seen });
  }
  // Replaced without the address and place it had, so a place that could not be found leaves no stale one.
  const known = maybeKnown.value;
  await db.replace(known._id, { ...Struct.omit(known, ["lastIpAddress", "lastLocation"]), ...seen });
  return known._id;
}

/** Keep requester-supplied text on its own line, with room for the rest of the Expo payload. */
function notificationValue(maybeText: Option.Option<string>, limit = 80): string {
  const cleaned = pipe(
    maybeText,
    Option.map((text) => text.replace(/[\p{C}\p{Zl}\p{Zp}]+/gu, " ").trim()),
    Option.filter((text) => text !== ""),
    Option.getOrElse(() => "unknown"),
  );
  const characters = Array.from(cleaned);
  return characters.length <= limit ? cleaned : characters.slice(0, limit - 1).join("") + "…";
}

export function signInRequestNotification(input: {
  /** None for a request deleted since the notification was scheduled. */
  readonly maybeRequest: Option.Option<Doc<"signInRequests">>;
  readonly maybeMachine: Option.Option<MachineShown>;
}) {
  const { maybeRequest, maybeMachine } = input;
  const callers = pipe(
    maybeRequest,
    Option.flatMapNullishOr((request) => request.callers),
    Option.getOrElse(() => []),
  )
    .map(executableCaller)
    .filter(({ programs }) => programs.length > 0);
  const limit = 320;
  const betweenCallers = " / ";
  const betweenPrograms = " › ";
  const chains = callers.map(({ programs }) => programs.join(betweenPrograms)).join(betweenCallers);
  // If the full line won't fit, share the space between callers and shorten their ancestry first.
  const askedBy =
    Array.from(chains).length <= limit
      ? chains
      : callers
          .map(({ programs }) => {
            const space = Math.floor((limit - (callers.length - 1) * betweenCallers.length) / callers.length);
            if (programs.length === 1) return notificationValue(Arr.head(programs), space);
            const names = space - betweenPrograms.length;
            const direct = notificationValue(Arr.last(programs), names - 1);
            const parents = notificationValue(Option.some(programs.slice(0, -1).join(betweenPrograms)), names - Array.from(direct).length);
            return [parents, direct].join(betweenPrograms);
          })
          .join(betweenCallers);
  const maybeCity = pipe(
    maybeRequest,
    Option.flatMapNullishOr((request) => request.location),
    Option.flatMapNullishOr((location) => location.city),
  );
  return {
    title: "Approve Sign-In?",
    body: [
      `jive version: ${notificationValue(Option.flatMap(maybeRequest, shownJiveVersionOf))}`,
      `device: ${notificationValue(Option.map(maybeMachine, ({ name }) => name))}`,
      `location: ${notificationValue(maybeCity)}`,
      `asked by: ${notificationValue(Option.some(askedBy), limit)}`,
    ].join("\n"),
  };
}

type StoredMachine = Required<Pick<Doc<"signInRequests">, "machine">>["machine"];

type MachineShown = Omit<StoredMachine, "publicKey"> & { readonly name: string; readonly trusted: boolean };

/**
 * The machine as the account the request is for knows it: the name it gave the machine and whether it trusts it, or
 * the operating system's name and untrusted when it has never approved a sign-in from that key.
 */
export async function describeMachine(
  db: DatabaseReader,
  input: { readonly maybeAccountId: Option.Option<Id<"accounts">>; readonly machine: StoredMachine },
): Promise<MachineShown> {
  const { publicKey, ...machine } = input.machine;
  const maybeKnown = Option.isNone(input.maybeAccountId) ? Option.none() : await computerWithKey(db, { accountId: input.maybeAccountId.value, publicKey });
  return {
    ...machine,
    name: Option.getOrElse(Option.flatMap(maybeKnown, shownNameOf), () => machine.osName),
    trusted: Option.exists(maybeKnown, ({ trusted }) => trusted),
  };
}

/**
 * What the history keeps of a request as it is deleted: what its approval page showed, for one nobody approved, refused or
 * claimed. None for any other, which ended by being answered.
 */
export async function shownIfUnanswered(db: DatabaseReader, request: Doc<"signInRequests">): Promise<Option.Option<ExpiredRequest>> {
  const answered =
    Option.isSome(Option.fromUndefinedOr(request.approvedAccountId)) ||
    Option.isSome(Option.fromUndefinedOr(request.refusedAt)) ||
    Option.isSome(Option.fromUndefinedOr(request.claimedAt));
  if (answered) return Option.none();
  const maybeOpener = Option.fromUndefinedOr(request.machine);
  const maybeMachine = Option.isNone(maybeOpener)
    ? Option.none()
    : Option.some(await describeMachine(db, { maybeAccountId: Option.fromUndefinedOr(request.forAccountId), machine: maybeOpener.value }));
  return Option.some({
    ...optionalField(
      "machine",
      Option.map(maybeMachine, (machine) => Struct.pick(machine, ["name", "trusted", "keyName"])),
    ),
    ...optionalField("jiveVersion", shownJiveVersionOf(request)),
  });
}

/**
 * A program's request that names no machine: opened through `signInRequests:open` with the program's last session, as
 * jive 0.12 and older do. The Jive app's own requests name no session, so they are not this.
 */
export const isUnidentifiedMachine = (request: Pick<Doc<"signInRequests">, "machine" | "forAccountId">): boolean =>
  Option.isNone(Option.fromUndefinedOr(request.machine)) && Option.isSome(Option.fromUndefinedOr(request.forAccountId));

/** The version of jive that made the request; none when it doesn't say. Only 0.12 and older name no machine. */
export const shownJiveVersionOf = (request: Pick<Doc<"signInRequests">, "machine" | "forAccountId" | "jiveVersion">): Option.Option<string> =>
  isUnidentifiedMachine(request) ? Option.some("0.12 or older") : Option.fromUndefinedOr(request.jiveVersion);
