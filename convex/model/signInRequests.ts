import { ConvexError } from "convex/values";
import type { Id } from "../_generated/dataModel";
import type { DatabaseReader, MutationCtx } from "../_generated/server";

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
  /** The name the person gave the machine when ticking "Trust this machine"; absent when they left it unticked. */
  readonly maybeTrustedMachineName: string | undefined;
}): Promise<void> {
  const id = ctx.db.normalizeId("signInRequests", input.requestId);
  const request = id === null ? null : await ctx.db.get(id);
  if (request === null || request.approvedAccountId !== undefined || request.claimedAt !== undefined || request.expiresAt <= Date.now()) {
    throw new ConvexError(UNUSABLE_SIGN_IN_REQUEST);
  }
  await ctx.db.patch(request._id, { approvedAccountId: input.accountId });
  if (request.machine !== undefined) await recordApprovedMachine(ctx, { accountId: input.accountId, machine: request.machine, maybeTrustedMachineName: input.maybeTrustedMachineName });
}

/**
 * Adds the machine to the account's machines, or updates it: ticking "Trust this machine" trusts it under the name
 * given; leaving it unticked keeps whatever the account already set, so one approval never untrusts a machine.
 */
async function recordApprovedMachine(ctx: MutationCtx, input: {
  readonly accountId: Id<"accounts">;
  readonly machine: { readonly publicKey: string; readonly osName: string; readonly keyStorage: string };
  readonly maybeTrustedMachineName: string | undefined;
}): Promise<void> {
  const now = Date.now();
  const trustedName = input.maybeTrustedMachineName === undefined ? undefined : (input.maybeTrustedMachineName.trim().slice(0, 80) || input.machine.osName);
  const known = await ctx.db.query("machines")
    .withIndex("by_account_and_public_key", (q) => q.eq("accountId", input.accountId).eq("publicKey", input.machine.publicKey))
    .unique();
  if (known === null) {
    await ctx.db.insert("machines", {
      accountId: input.accountId,
      publicKey: input.machine.publicKey,
      name: trustedName ?? input.machine.osName,
      trusted: trustedName !== undefined,
      keyStorage: input.machine.keyStorage,
      firstApprovedAt: now,
      lastApprovedAt: now,
    });
    return;
  }
  await ctx.db.patch(known._id, {
    lastApprovedAt: now,
    keyStorage: input.machine.keyStorage,
    ...(trustedName === undefined ? {} : { name: trustedName, trusted: true }),
  });
}

/**
 * The sentence a phone shows for a sign-in request: who asks, from which machine and whether the account trusts it,
 * and from where. `callers` are the request's callers, each its program names with the direct caller last; the two
 * nearest the request are named (`agenticloud-connect › jive login`).
 */
export function signInRequestSentence(input: {
  readonly username: string;
  readonly callers: ReadonlyArray<{ readonly programs: ReadonlyArray<string> }>;
  readonly maybeMachine: { readonly name: string; readonly trusted: boolean } | undefined;
  readonly maybeIpAddress: string | undefined;
}): string {
  const askers = input.callers.map(({ programs }) => programs.slice(-2).join(" › ")).filter((asker) => asker !== "");
  const who = askers.length === 0 ? "A program" : askers.join(" and ");
  const where = input.maybeMachine === undefined
    ? ""
    : ` on ${input.maybeMachine.name} (${input.maybeMachine.trusted ? "trusted" : "untrusted"} machine${input.maybeIpAddress === undefined ? "" : `, ${input.maybeIpAddress}`})`;
  return `${who}${where} asks to sign in as ${input.username}. Tap to approve with your passkey.`;
}

/**
 * The machine as the account the request is for knows it: the name it gave the machine and whether it trusts it, or
 * the operating system's name and untrusted when it has never approved a sign-in from that key.
 */
export async function describeMachine(db: DatabaseReader, input: {
  readonly accountId: Id<"accounts"> | undefined;
  readonly machine: { readonly publicKey: string; readonly osName: string; readonly keyStorage: string };
}): Promise<{ readonly name: string; readonly osName: string; readonly trusted: boolean; readonly keyStorage: string }> {
  const accountId = input.accountId;
  const known = accountId === undefined ? null : await db.query("machines")
    .withIndex("by_account_and_public_key", (q) => q.eq("accountId", accountId).eq("publicKey", input.machine.publicKey))
    .unique();
  return {
    name: known === null ? input.machine.osName : known.name,
    osName: input.machine.osName,
    trusted: known !== null && known.trusted,
    keyStorage: input.machine.keyStorage,
  };
}
