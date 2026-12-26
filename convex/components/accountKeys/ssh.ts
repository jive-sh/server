import { ConvexError, v } from "convex/values";
import { Effect, Option, Struct, pipe } from "effect";
import { internal } from "./_generated/api";
import { action, internalMutation, internalQuery, mutation, query, type DatabaseReader } from "./_generated/server";
import { openWithDeploymentKey, sealWithDeploymentKey } from "../../model/sealing";
import { generateSshKey, publicKeyWithComment, signWithSshKey } from "./sshKeys";

/**
 * The account's SSH key. The installing app checks the session, then calls these with the account id. One key per
 * account. The private key is sealed under the component's `CONNECTION_KEY`, which the app forwards.
 */

const NO_KEY = "This account has no SSH key yet. Create one first.";

const sealedFailure = (e: { readonly message: string }) => new Error(`the account's SSH key: ${e.message}`);

const arrayBuffer = (bytes: Uint8Array): ArrayBuffer => bytes.slice().buffer;

const keyRow = async (db: DatabaseReader, accountId: string) =>
  Option.fromNullOr(
    await db
      .query("sshKeys")
      .withIndex("by_account", (q) => q.eq("accountId", accountId))
      .unique(),
  );

const sealedKey = v.object({ sealedPrivateKey: v.string(), keyVersion: v.number() });
const sealedKeyOf = async (db: DatabaseReader, accountId: string) =>
  Option.match(await keyRow(db, accountId), { onNone: () => {}, onSome: Struct.pick(["sealedPrivateKey", "keyVersion"]) });

/** The account's public key, creating the key on the first call. Idempotent: one key per account. */
export const createKey = action({
  args: { accountId: v.string() },
  returns: v.object({ publicKey: v.string() }),
  handler: async (ctx, { accountId }) => {
    const maybeExisting = Option.fromNullOr(await ctx.runQuery(internal.ssh.publicKeyForAccount, { accountId }));
    if (Option.isSome(maybeExisting)) return { publicKey: maybeExisting.value };
    const generated = await generateSshKey();
    const { sealed, keyVersion } = await Effect.runPromise(pipe(sealWithDeploymentKey(generated.privateKeyPkcs8), Effect.mapError(sealedFailure)));
    const publicKey = await ctx.runMutation(internal.ssh.storeKey, {
      accountId,
      publicKey: generated.publicKey,
      sealedPrivateKey: sealed,
      keyVersion,
    });
    return { publicKey };
  },
});

/**
 * Gives every stored public key line the comment `jive.sh` (`publicKeyWithComment`), replacing the `<username>@jive.sh` keys
 * made before 0.63.0 had. Only the comment changes. Answers how many lines it rewrote; run again, it rewrites none.
 */
export const setKeyComments = mutation({
  args: {},
  returns: v.number(),
  handler: async (ctx) => {
    let rewritten = 0;
    for (const key of await ctx.db.query("sshKeys").collect()) {
      const maybeRewritten = Option.filter(publicKeyWithComment(key.publicKey), (publicKey) => publicKey !== key.publicKey);
      if (Option.isNone(maybeRewritten)) continue;
      await ctx.db.patch(key._id, { publicKey: maybeRewritten.value });
      rewritten += 1;
    }
    return rewritten;
  },
});

/** The account's OpenSSH public key, or null before `createKey`. */
export const publicKey = query({
  args: { accountId: v.string() },
  returns: v.union(v.null(), v.object({ publicKey: v.string() })),
  handler: async (ctx, { accountId }) => Option.match(await keyRow(ctx.db, accountId), { onNone: () => {}, onSome: Struct.pick(["publicKey"]) }),
});

/**
 * Signs `data` with the account's SSH key. The signature is SSH's encoding (`string "ssh-ed25519" || string
 * <64-byte signature>`). This does not read `data`.
 */
export const sign = action({
  args: { accountId: v.string(), data: v.bytes() },
  returns: v.object({ signature: v.bytes() }),
  handler: async (ctx, { accountId, data }) => {
    const { sealedPrivateKey, keyVersion } = Option.getOrThrowWith(
      Option.fromNullOr(await ctx.runQuery(internal.ssh.sealedForAccount, { accountId })),
      () => new ConvexError(NO_KEY),
    );
    const privateKeyPkcs8 = await Effect.runPromise(pipe(openWithDeploymentKey({ sealed: sealedPrivateKey, keyVersion }), Effect.mapError(sealedFailure)));
    const signature = await signWithSshKey(privateKeyPkcs8, new Uint8Array(data));
    return { signature: arrayBuffer(signature) };
  },
});

/** The sealed private key, or null when the account has none. The ciphertext, never the opened key. */
export const sealed = query({
  args: { accountId: v.string() },
  returns: v.union(v.null(), sealedKey),
  handler: (ctx, { accountId }) => sealedKeyOf(ctx.db, accountId),
});

export const publicKeyForAccount = internalQuery({
  args: { accountId: v.string() },
  returns: v.union(v.null(), v.string()),
  handler: async (ctx, { accountId }) => Option.match(await keyRow(ctx.db, accountId), { onNone: () => {}, onSome: ({ publicKey }) => publicKey }),
});

const DIFFERENT_KEY = "This account already has a different SSH key in accountKeys.";

/**
 * Copies a key that already exists, still sealed. The same public key is left as it is. A different public key
 * already stored for the account is a failure, so a second key is never written over the first.
 */
export const importExisting = mutation({
  args: {
    accountId: v.string(),
    publicKey: v.string(),
    sealedPrivateKey: v.string(),
    keyVersion: v.number(),
    createdAt: v.number(),
  },
  returns: v.union(v.literal("copied"), v.literal("alreadyPresent")),
  handler: async (ctx, args) => {
    const maybeExisting = await keyRow(ctx.db, args.accountId);
    if (Option.isSome(maybeExisting)) {
      if (maybeExisting.value.publicKey !== args.publicKey) throw new ConvexError(DIFFERENT_KEY);
      return "alreadyPresent";
    }
    await ctx.db.insert("sshKeys", args);
    return "copied";
  },
});

/** Stores the key unless one was stored meanwhile, and returns the public key the account ends up with. */
export const storeKey = internalMutation({
  args: { accountId: v.string(), publicKey: v.string(), sealedPrivateKey: v.string(), keyVersion: v.number() },
  returns: v.string(),
  handler: async (ctx, args) => {
    const maybeExisting = await keyRow(ctx.db, args.accountId);
    if (Option.isSome(maybeExisting)) return maybeExisting.value.publicKey;
    await ctx.db.insert("sshKeys", { ...args, createdAt: Date.now() });
    return args.publicKey;
  },
});

export const sealedForAccount = internalQuery({
  args: { accountId: v.string() },
  returns: v.union(v.null(), sealedKey),
  handler: (ctx, { accountId }) => sealedKeyOf(ctx.db, accountId),
});
