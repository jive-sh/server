import { ConvexError } from "convex/values";
import type { Id } from "../_generated/dataModel";
import type { DatabaseReader, MutationCtx } from "../_generated/server";
import { placeNameOf, type CoarseLocation } from "./ipLocation";
import { changeEvent, eventOfRequest, recordEvent } from "./deviceEvents";
import { deviceWithKey, insertDevice, nameOf } from "./linkedDevices";
import { nicknameOf } from "./machines";

/** How long a program's sign-in request can be approved and claimed. */
export const SIGN_IN_REQUEST_MS = 10 * 60 * 1000;

export const UNUSABLE_SIGN_IN_REQUEST = "This sign-in request has expired or was already used. Start again from the program that opened it.";

/**
 * Approves a pending request for the account that just proved a passkey, inside the same transaction that opens
 * the person's session, so a failed approval leaves no session behind.
 */
export async function approveSignInRequest(ctx: MutationCtx, input: {
  readonly requestId: string;
  readonly accountId: Id<"accounts">;
  /** The passkey that approves it, and the session its ceremony opened. */
  readonly passkeyId: Id<"passkeys">;
  readonly sessionId: Id<"sessions">;
  /** The name the person gave the machine when ticking "Trust this machine"; absent when they left it unticked. */
  readonly maybeTrustedMachineName: string | undefined;
}): Promise<void> {
  const id = ctx.db.normalizeId("signInRequests", input.requestId);
  const request = id === null ? null : await ctx.db.get(id);
  if (request === null || request.approvedAccountId !== undefined || request.claimedAt !== undefined || request.expiresAt <= Date.now()) {
    throw new ConvexError(UNUSABLE_SIGN_IN_REQUEST);
  }
  await ctx.db.patch(request._id, { approvedAccountId: input.accountId, approvedPasskeyId: input.passkeyId });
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
      ...(request.callers === undefined ? {} : { callers: request.callers }),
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

/**
 * What a phone shows for a sign-in request: who asks, from which machine, whether the account trusts it, and from
 * where. Trust is a label whose job is to make a fake machine stand out (Alex, 2026-11-28: "if it shows up as not
 * trusted then it'll immediately be sus"), so an untrusted machine is named so in the title as well as the text, with
 * ⚠ against a trusted machine's ✓, never a color alone. `callers` are the request's callers, each its program names
 * with the direct caller last; the two nearest the request are named (`agenticloud-connect › jive login`).
 */
export function signInRequestNotification(input: {
  readonly username: string;
  /**
   * A program's request naming no machine (jive 0.12 or older), with when that machine last signed in when known.
   * Absent for a request that names its machine.
   */
  readonly maybeUnidentified: { readonly previousSignInAt?: number } | undefined;
  readonly callers: ReadonlyArray<{ readonly programs: ReadonlyArray<string> }>;
  readonly maybeMachine: { readonly name: string; readonly trusted: boolean; readonly keyName?: string } | undefined;
  readonly maybeIpAddress: string | undefined;
  readonly maybeLocation: CoarseLocation | undefined;
}): { readonly title: string; readonly body: string } {
  if (input.maybeUnidentified !== undefined) {
    const lastSignedIn = input.maybeUnidentified.previousSignInAt === undefined ? "" : ` It last signed in on ${dayOf(input.maybeUnidentified.previousSignInAt)}.`;
    return {
      title: "⚠ Sign in from an unknown machine?",
      body: `An old version of jive, on a machine Jive can't identify, asks to sign in as ${input.username}.${lastSignedIn} Upgrade jive on that machine (jive upgrade) to see its name and where it is.`,
    };
  }
  const askers = input.callers.map(({ programs }) => programs.slice(-2).join(" › ")).filter((asker) => asker !== "");
  const who = askers.length === 0 ? "A program" : askers.join(" and ");
  const machine = input.maybeMachine;
  const keyPart = machine?.keyName === undefined ? "" : ` (key ${machine.keyName})`;
  const on = machine === undefined ? "" : ` on ${machine.trusted ? "✓ trusted" : "⚠ untrusted"} machine "${machine.name}"${keyPart}`;
  const place = input.maybeLocation === undefined ? undefined : placeNameOf(input.maybeLocation);
  const address = input.maybeIpAddress === undefined ? "" : place === undefined ? ` from ${input.maybeIpAddress}` : ` from ${place} (${input.maybeIpAddress})`;
  return {
    title: machine !== undefined && !machine.trusted ? "⚠ Sign in from an untrusted machine?" : "Sign in to Jive?",
    body: `${who}${on}${address} asks to sign in as ${input.username}. Tap to approve with your passkey.`,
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

/** `26 Nov 2026, 14:02 UTC`: a day a person can match against when they last signed a machine in. */
const dayOf = (epochMs: number): string =>
  `${new Date(epochMs).toLocaleString("en-GB", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", timeZone: "UTC" })} UTC`;

/**
 * A program's request that names no machine: opened through `signInRequests:open` with the program's last session, as
 * jive 0.12 and older do. The Jive app's own requests name no session, so they are not this.
 */
export const isUnidentifiedMachine = (request: { readonly machine?: unknown; readonly forAccountId?: unknown }): boolean =>
  request.machine === undefined && request.forAccountId !== undefined;
