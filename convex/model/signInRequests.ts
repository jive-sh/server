import { executableCaller, storedCaller } from "./signInCallers";
import { ConvexError } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import type { DatabaseReader, MutationCtx } from "../_generated/server";
import type { CoarseLocation } from "./ipLocation";
import { changeEvent, eventOfRequest, recordEvent } from "./deviceEvents";
import { deviceWithKey, insertDevice, nameOf } from "./linkedDevices";
import { nicknameOf } from "./machines";

/** How long a program's sign-in request can be approved and claimed. */
export const SIGN_IN_REQUEST_MS = 10 * 60 * 1000;

export const UNUSABLE_SIGN_IN_REQUEST = "This sign-in request has expired or was already used. Start again from the program that opened it.";

/** Whether a request can still end in a session: not claimed, refused or expired. */
export const isPending = (request: Doc<"signInRequests">): boolean =>
  request.claimedAt === undefined && request.refusedAt === undefined && request.expiresAt > Date.now();

/**
 * Approves a pending request for the account that just proved a passkey, inside the same transaction that opens
 * the person's session, so a failed approval leaves no session behind.
 */
export async function approveSignInRequest(ctx: MutationCtx, input: {
  readonly requestId: string;
  /** Present for direct-link approval. Session-admin approval has already been checked in this transaction. */
  readonly approvalLinkHash?: string;
  readonly accountId: Id<"accounts">;
  /** The passkey that approves it, and the session its ceremony opened. */
  readonly passkeyId: Id<"passkeys">;
  readonly sessionId: Id<"sessions">;
  /** The name the person gave the machine when ticking "Trust this machine"; absent when they left it unticked. */
  readonly maybeTrustedMachineName: string | undefined;
}): Promise<void> {
  const id = ctx.db.normalizeId("signInRequests", input.requestId);
  const request = id === null ? null : await ctx.db.get(id);
  if (request === null || request.approvedAccountId !== undefined || !isPending(request)
      || (input.approvalLinkHash !== undefined && request.approvalLinkHash !== input.approvalLinkHash)) {
    throw new ConvexError(UNUSABLE_SIGN_IN_REQUEST);
  }
  await ctx.db.patch(request._id, { approvedAccountId: input.accountId, approvalLinkHash: undefined, approvedPasskeyId: input.passkeyId, approvedAt: Date.now() });
  const maybeDeviceId = request.machine === undefined ? undefined : await recordApprovedMachine(ctx, {
    accountId: input.accountId,
    machine: request.machine,
    maybeIpAddress: request.ipAddress,
    maybeLocation: request.location,
    maybeTrustedMachineName: input.maybeTrustedMachineName,
  });
  const decision = { outcome: "approved" as const, decidedBySessionId: input.sessionId, ...(maybeDeviceId === undefined ? {} : { deviceId: maybeDeviceId }) };
  const event = await eventOfRequest(ctx.db, { requestId: request._id, accountId: input.accountId });
  if (event !== null) await changeEvent(ctx.db, { event, change: decision });
  else {
    await recordEvent(ctx.db, {
      accountId: input.accountId,
      at: request._creationTime,
      event: "request",
      requestId: request._id,
      ...(request.callers === undefined ? {} : { callers: request.callers.map(storedCaller) }),
      ...(request.ipAddress === undefined ? {} : { ipAddress: request.ipAddress }),
      ...(request.location === undefined ? {} : { location: request.location }),
      ...decision,
    });
  }
}

/**
 * Adds the machine to the account's linked devices, or updates it: ticking "Trust this machine" trusts it under the name
 * given; leaving it unticked keeps whatever the account already set, so one approval never untrusts a machine. Each
 * approval also records the OS name and the rough location of this request, which the account's device list shows
 * (`linkedDevices:list`); a request whose address could not be placed clears the location, so it never shows a stale one.
 */
async function recordApprovedMachine(ctx: MutationCtx, input: {
  readonly accountId: Id<"accounts">;
  readonly machine: { readonly publicKey: string; readonly osName: string; readonly keyStorage: string };
  readonly maybeIpAddress: string | undefined;
  readonly maybeLocation: CoarseLocation | undefined;
  readonly maybeTrustedMachineName: string | undefined;
}): Promise<Id<"linkedDevices">> {
  const now = Date.now();
  const trustedName = input.maybeTrustedMachineName === undefined ? undefined : nicknameOf({ typed: input.maybeTrustedMachineName, fallback: input.machine.osName });
  const known = await deviceWithKey(ctx.db, { accountId: input.accountId, publicKey: input.machine.publicKey });
  const seen = {
    keyStorage: input.machine.keyStorage,
    osName: input.machine.osName,
    lastSignedInAt: now,
    ...(trustedName === undefined ? {} : { nickname: trustedName, trusted: true }),
    ...(input.maybeIpAddress === undefined ? {} : { lastIpAddress: input.maybeIpAddress }),
  };
  if (known === null) {
    return await insertDevice(ctx.db, {
      accountId: input.accountId,
      kind: "computer",
      publicKey: input.machine.publicKey,
      trusted: false,
      firstSeenAt: now,
      ...(input.maybeLocation === undefined ? {} : { lastLocation: input.maybeLocation }),
      ...seen,
    });
  }
  // Patching a field to undefined removes it, so a place that could not be found leaves no stale one.
  await ctx.db.patch(known._id, { lastIpAddress: input.maybeIpAddress, lastLocation: input.maybeLocation, ...seen });
  return known._id;
}

/** Keep requester-supplied text on its own line, with room for the rest of the Expo payload. */
function notificationValue(value: string | undefined, limit = 80): string {
  const cleaned = value?.replace(/[\p{C}\p{Zl}\p{Zp}]+/gu, " ").trim() || "unknown";
  const characters = Array.from(cleaned);
  return characters.length <= limit ? cleaned : characters.slice(0, limit - 1).join("") + "…";
}

export function signInRequestNotification(request: Doc<"signInRequests"> | null, machine: Awaited<ReturnType<typeof describeMachine>> | undefined) {
  const callers = (request?.callers ?? []).map(executableCaller).filter(({ programs }) => programs.length > 0);
  const limit = 320;
  const betweenCallers = " / ";
  const betweenPrograms = " › ";
  const chains = callers.map(({ programs }) => programs.join(betweenPrograms)).join(betweenCallers);
  // If the full line won't fit, share the space between callers and shorten their ancestry first.
  const askedBy = Array.from(chains).length <= limit ? chains : callers.map(({ programs }) => {
    const space = Math.floor((limit - (callers.length - 1) * betweenCallers.length) / callers.length);
    if (programs.length === 1) return notificationValue(programs[0], space);
    const names = space - betweenPrograms.length;
    const direct = notificationValue(programs.at(-1), names - 1);
    const parents = notificationValue(programs.slice(0, -1).join(betweenPrograms), names - Array.from(direct).length);
    return [parents, direct].join(betweenPrograms);
  }).join(betweenCallers);
  const location = request?.location;
  const place = [location?.city, location?.region, location?.countryCode].filter((part) => part?.trim()).join(", ");
  const trust = machine === undefined
    ? request !== null && isUnidentifiedMachine(request) ? "⚠ Not trusted" : "unknown"
    : machine.trusted ? "✓ Trusted" : "⚠ Not trusted";
  const key = machine?.keyName === undefined ? "" : ` · key ${notificationValue(machine.keyName)}`;
  return {
    title: "Approve Sign-In?",
    body: [
      `asked by: ${notificationValue(askedBy, limit)}`,
      `device: ${notificationValue(machine?.name)}${key}`,
      `trust: ${trust}`,
      `jive version: ${notificationValue(request === null ? undefined : jiveVersionOf(request))}`,
      `location (unverified): ${notificationValue(place)}`,
      `IP address (unverified): ${notificationValue(request?.ipAddress)}`,
      `time: ${request === null ? "unknown" : new Date(request._creationTime).toISOString()}`,
    ].join("\n"),
  };
}

/**
 * The machine as the account the request is for knows it: the name it gave the machine and whether it trusts it, or
 * the operating system's name and untrusted when it has never approved a sign-in from that key.
 */
export async function describeMachine(db: DatabaseReader, input: {
  readonly accountId: Id<"accounts"> | undefined;
  readonly machine: { readonly publicKey: string; readonly osName: string; readonly keyStorage: string; readonly keyName?: string };
}): Promise<{ readonly name: string; readonly osName: string; readonly trusted: boolean; readonly keyStorage: string; readonly keyName?: string }> {
  const accountId = input.accountId;
  const known = accountId === undefined ? null : await deviceWithKey(db, { accountId, publicKey: input.machine.publicKey });
  return {
    name: known === null ? input.machine.osName : nameOf(known) ?? input.machine.osName,
    osName: input.machine.osName,
    trusted: known !== null && known.trusted,
    keyStorage: input.machine.keyStorage,
    ...(input.machine.keyName === undefined ? {} : { keyName: input.machine.keyName }),
  };
}

/**
 * A program's request that names no machine: opened through `signInRequests:open` with the program's last session, as
 * jive 0.12 and older do. The Jive app's own requests name no session, so they are not this.
 */
export const isUnidentifiedMachine = (request: { readonly machine?: unknown; readonly forAccountId?: unknown }): boolean =>
  request.machine === undefined && request.forAccountId !== undefined;

/** The version of jive that made the request; undefined when it doesn't say. Only 0.12 and older name no machine. */
export const jiveVersionOf = (request: { readonly machine?: unknown; readonly forAccountId?: unknown; readonly jiveVersion?: string }): string | undefined =>
  isUnidentifiedMachine(request) ? "0.12 or older" : request.jiveVersion;
