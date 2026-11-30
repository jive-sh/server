import { ConvexError, v } from "convex/values";
import type { Doc } from "./_generated/dataModel";
import { mutation, query, type DatabaseWriter } from "./_generated/server";
import { nameOf } from "./model/linkedDevices";
import { nicknameOf } from "./model/machines";
import { machineKeyNameOf } from "./model/naming";
import { NOT_SIGNED_IN, resolveAndExtendSession, resolveSession } from "./model/sessions";
import { coarseLocation } from "./schema";

/**
 * The account's computers among its linked devices, for apps that came before `linkedDevices.ts`, which replaces every
 * call here. A machine's id is its device's.
 */

const NO_SUCH_MACHINE = "That machine is not one of this account's machines.";

const machineShown = v.object({
  machineId: v.string(),
  /** The nickname the account gave it, or its OS name until then. */
  name: v.string(),
  osName: v.optional(v.string()),
  /** Three words from the SHA-256 of its public key (`model/naming.ts`), the name a copied nickname can't fake. */
  keyName: v.string(),
  trusted: v.boolean(),
  keyStorage: v.string(),
  firstSignedInAt: v.number(),
  lastSignedInAt: v.number(),
  location: v.optional(coarseLocation),
});

/** The account's machines, the one that signed in last first. A query, so asking does not extend the session. */
export const list = query({
  args: { sessionToken: v.string() },
  returns: v.array(machineShown),
  handler: async (ctx, { sessionToken }) => {
    const session = await resolveSession(ctx.db, sessionToken);
    if (session === null) throw new ConvexError(NOT_SIGNED_IN);
    const devices = await ctx.db.query("linkedDevices").withIndex("by_account", (q) => q.eq("accountId", session.accountId)).collect();
    const shown = await Promise.all(devices.flatMap((device) => device.publicKey === undefined ? [] : [{ device, publicKey: device.publicKey }]).map(async ({ device, publicKey }) => ({
      machineId: device._id as string,
      name: nameOf(device) ?? "",
      ...(device.osName === undefined ? {} : { osName: device.osName }),
      keyName: await machineKeyNameOf(publicKey),
      trusted: device.trusted,
      keyStorage: device.keyStorage ?? "",
      firstSignedInAt: device.firstSeenAt,
      lastSignedInAt: device.lastSignedInAt ?? device.firstSeenAt,
      ...(device.lastLocation === undefined ? {} : { location: device.lastLocation }),
    })));
    return shown.sort((a, b) => b.lastSignedInAt - a.lastSignedInAt);
  },
});

/** The account's machine `machineId` names, after extending the session; refuses one of another account. */
async function ownMachine(db: DatabaseWriter, input: { readonly sessionToken: string; readonly machineId: string }): Promise<Doc<"linkedDevices">> {
  const session = await resolveAndExtendSession(db, input.sessionToken);
  if (session === null) throw new ConvexError(NOT_SIGNED_IN);
  const id = db.normalizeId("linkedDevices", input.machineId);
  const device = id === null ? null : await db.get(id);
  if (device === null || device.accountId !== session.accountId || device.publicKey === undefined) throw new ConvexError(NO_SUCH_MACHINE);
  return device;
}

/** The nickname typed; undefined for a blank one, so the machine goes back to its OS name. */
const typedNickname = (nickname: string): string | undefined => {
  const typed = nicknameOf({ typed: nickname, fallback: "" });
  return typed === "" ? undefined : typed;
};

export const trust = mutation({
  args: { sessionToken: v.string(), machineId: v.string(), nickname: v.string() },
  returns: v.null(),
  handler: async (ctx, { sessionToken, machineId, nickname }) => {
    const machine = await ownMachine(ctx.db, { sessionToken, machineId });
    await ctx.db.patch(machine._id, { trusted: true, nickname: typedNickname(nickname) });
    return null;
  },
});

export const rename = mutation({
  args: { sessionToken: v.string(), machineId: v.string(), nickname: v.string() },
  returns: v.null(),
  handler: async (ctx, { sessionToken, machineId, nickname }) => {
    const machine = await ownMachine(ctx.db, { sessionToken, machineId });
    await ctx.db.patch(machine._id, { nickname: typedNickname(nickname) });
    return null;
  },
});

export const untrust = mutation({
  args: { sessionToken: v.string(), machineId: v.string() },
  returns: v.null(),
  handler: async (ctx, { sessionToken, machineId }) => {
    const machine = await ownMachine(ctx.db, { sessionToken, machineId });
    await ctx.db.patch(machine._id, { trusted: false });
    return null;
  },
});
