import { ConvexError, v } from "convex/values";
import { Array as Arr, Option, Struct } from "effect";
import type { Doc } from "./_generated/dataModel";
import { mutation, query, type DatabaseWriter } from "./_generated/server";
import { documentOf } from "./model/documents";
import { changeNickname, shownNameOf } from "./model/linkedDevices";
import { typedNickname } from "./model/machines";
import { machineKeyNameOf } from "./model/naming";
import { optionalField } from "./model/optionalField";
import { extendedSession, liveSession, notSignedIn } from "./model/sessions";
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
    const { accountId } = Option.getOrThrowWith(await liveSession(ctx.db, sessionToken), notSignedIn);
    const devices = await ctx.db
      .query("linkedDevices")
      .withIndex("by_account", (q) => q.eq("accountId", accountId))
      .collect();
    const machines = Arr.getSomes(devices.map((device) => Option.map(Option.fromUndefinedOr(device.publicKey), (publicKey) => ({ device, publicKey }))));
    const shown = await Promise.all(
      machines.map(async ({ device, publicKey }) => ({
        machineId: device._id,
        // These apps' answer has no way to leave out a name or where the key is kept, so one not known is empty.
        name: Option.getOrElse(shownNameOf(device), () => ""),
        ...Struct.pick(device, ["osName"]),
        keyName: await machineKeyNameOf(publicKey),
        trusted: device.trusted,
        keyStorage: Option.getOrElse(Option.fromUndefinedOr(device.keyStorage), () => ""),
        firstSignedInAt: device.firstSeenAt,
        lastSignedInAt: Option.getOrElse(Option.fromUndefinedOr(device.lastSignedInAt), () => device.firstSeenAt),
        ...optionalField("location", Option.fromUndefinedOr(device.lastLocation)),
      })),
    );
    return shown.sort((a, b) => b.lastSignedInAt - a.lastSignedInAt);
  },
});

/** The account's machine `machineId` names, after extending the session; refuses one of another account. */
async function ownMachine(db: DatabaseWriter, input: { readonly sessionToken: string; readonly machineId: string }): Promise<Doc<"linkedDevices">> {
  const session = Option.getOrThrowWith(await extendedSession(db, input.sessionToken), notSignedIn);
  const maybeDevice = await documentOf(db, Option.fromNullOr(db.normalizeId("linkedDevices", input.machineId)));
  return Option.getOrThrowWith(
    Option.filter(maybeDevice, (device) => device.accountId === session.accountId && Option.isSome(Option.fromUndefinedOr(device.publicKey))),
    () => new ConvexError(NO_SUCH_MACHINE),
  );
}

export const trust = mutation({
  args: { sessionToken: v.string(), machineId: v.string(), nickname: v.string() },
  returns: v.null(),
  handler: async (ctx, { sessionToken, machineId, nickname }) => {
    const machine = await ownMachine(ctx.db, { sessionToken, machineId });
    await changeNickname(ctx.db, { ...machine, trusted: true }, typedNickname(nickname));
  },
});

export const rename = mutation({
  args: { sessionToken: v.string(), machineId: v.string(), nickname: v.string() },
  returns: v.null(),
  handler: async (ctx, { sessionToken, machineId, nickname }) => {
    const machine = await ownMachine(ctx.db, { sessionToken, machineId });
    await changeNickname(ctx.db, machine, typedNickname(nickname));
  },
});

export const untrust = mutation({
  args: { sessionToken: v.string(), machineId: v.string() },
  returns: v.null(),
  handler: async (ctx, { sessionToken, machineId }) => {
    const machine = await ownMachine(ctx.db, { sessionToken, machineId });
    await ctx.db.patch(machine._id, { trusted: false });
  },
});
