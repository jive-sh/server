import { ConvexError, v } from "convex/values";
import type { Doc } from "./_generated/dataModel";
import { mutation, query, type DatabaseWriter } from "./_generated/server";
import { nicknameOf } from "./model/machines";
import { machineKeyNameOf } from "./model/naming";
import { NOT_SIGNED_IN, resolveAndExtendSession, resolveSession } from "./model/sessions";
import { coarseLocation } from "./schema";

/**
 * The account's machines, as its home page lists them (Alex, 2026-11-29: "why does this not show … the trusted vs
 * untrusted machines feature?"): every machine whose sign-in request the account approved (`model/signInRequests.ts`
 * records each one), and the three changes a person makes to one, trusting it under a nickname, renaming it and
 * untrusting it. Trust is a label only: every sign-in still needs the passkey. A request from jive 0.12 or older names
 * no machine, so no machine of that kind is listed.
 */

const NO_SUCH_MACHINE = "That machine is not one of this account's machines.";

const machineShown = v.object({
  machineId: v.string(),
  /** The nickname the account gave it, or its OS name until then. */
  name: v.string(),
  /** What its operating system calls it, as its last approved request said; absent for a machine last approved before 0.17. */
  osName: v.optional(v.string()),
  /** Three words from the SHA-256 of its public key (`model/naming.ts`), the name a copied nickname can't fake. */
  keyName: v.string(),
  trusted: v.boolean(),
  keyStorage: v.string(),
  firstSignedInAt: v.number(),
  lastSignedInAt: v.number(),
  /** Roughly where its last approved request came from; absent when that address could not be placed, or before 0.17. */
  location: v.optional(coarseLocation),
});

/** The account's machines, the one that signed in last first. A query, so asking does not extend the session. */
export const list = query({
  args: { sessionToken: v.string() },
  returns: v.array(machineShown),
  handler: async (ctx, { sessionToken }) => {
    const session = await resolveSession(ctx.db, sessionToken);
    if (session === null) throw new ConvexError(NOT_SIGNED_IN);
    const machines = await ctx.db.query("machines").withIndex("by_account", (q) => q.eq("accountId", session.accountId)).collect();
    const shown = await Promise.all(machines.map(async (machine) => ({
      machineId: machine._id,
      name: machine.name,
      ...(machine.osName === undefined ? {} : { osName: machine.osName }),
      keyName: await machineKeyNameOf(machine.publicKey),
      trusted: machine.trusted,
      keyStorage: machine.keyStorage,
      firstSignedInAt: machine.firstApprovedAt,
      lastSignedInAt: machine.lastApprovedAt,
      ...(machine.lastLocation === undefined ? {} : { location: machine.lastLocation }),
    })));
    return shown.sort((a, b) => b.lastSignedInAt - a.lastSignedInAt);
  },
});

/** The account's machine `machineId` names, after extending the session; refuses a machine of another account. */
async function ownMachine(db: DatabaseWriter, input: { readonly sessionToken: string; readonly machineId: string }): Promise<Doc<"machines">> {
  const session = await resolveAndExtendSession(db, input.sessionToken);
  if (session === null) throw new ConvexError(NOT_SIGNED_IN);
  const id = db.normalizeId("machines", input.machineId);
  const machine = id === null ? null : await db.get(id);
  if (machine === null || machine.accountId !== session.accountId) throw new ConvexError(NO_SUCH_MACHINE);
  return machine;
}

/** The name a blank nickname falls back to: the OS name, or for a machine last approved before 0.17 the name it has. */
const fallbackNameOf = (machine: Doc<"machines">): string => machine.osName === undefined ? machine.name : machine.osName;

/** Trusts the machine under `nickname`, as ticking "Trust this machine" on a sign-in request does. */
export const trust = mutation({
  args: { sessionToken: v.string(), machineId: v.string(), nickname: v.string() },
  returns: v.null(),
  handler: async (ctx, { sessionToken, machineId, nickname }) => {
    const machine = await ownMachine(ctx.db, { sessionToken, machineId });
    await ctx.db.patch(machine._id, { trusted: true, name: nicknameOf({ typed: nickname, fallback: fallbackNameOf(machine) }) });
    return null;
  },
});

/** Changes the machine's nickname and leaves its trust as it is. */
export const rename = mutation({
  args: { sessionToken: v.string(), machineId: v.string(), nickname: v.string() },
  returns: v.null(),
  handler: async (ctx, { sessionToken, machineId, nickname }) => {
    const machine = await ownMachine(ctx.db, { sessionToken, machineId });
    await ctx.db.patch(machine._id, { name: nicknameOf({ typed: nickname, fallback: fallbackNameOf(machine) }) });
    return null;
  },
});

/** Stops trusting the machine; it keeps its nickname, and its next sign-in request shows ⚠ untrusted. */
export const untrust = mutation({
  args: { sessionToken: v.string(), machineId: v.string() },
  returns: v.null(),
  handler: async (ctx, { sessionToken, machineId }) => {
    const machine = await ownMachine(ctx.db, { sessionToken, machineId });
    await ctx.db.patch(machine._id, { trusted: false });
    return null;
  },
});
