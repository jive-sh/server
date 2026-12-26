import { expect, test } from "bun:test";
import { Option } from "effect";
import { convexTest } from "convex-test";
import { componentsGeneric, type FunctionReference } from "convex/server";
import { v } from "convex/values";
import schema from "../convex/schema";
import accountKeysSchema from "../convex/components/accountKeys/schema";
import { mutation, query } from "../convex/components/accountKeys/_generated/server";
import { generateSshKey, publicKeyWithComment, SSH_KEY_COMMENT } from "../convex/components/accountKeys/sshKeys";

/** An account key's public key line names no account: its comment is `jive.sh` (Alex, 2026-12-05). */

const keyFixture = {
  insert: mutation({ args: { value: v.any() }, handler: (ctx, { value }) => ctx.db.insert("sshKeys", value) }),
  publicKeys: query({ args: {}, handler: async (ctx) => (await ctx.db.query("sshKeys").collect()).map((key) => key.publicKey) }),
};
const fixture = (name: keyof typeof keyFixture) => componentsGeneric().accountKeys.fixture![name] as unknown as FunctionReference<"mutation" | "query", "internal">;
const setKeyComments = componentsGeneric().accountKeys.ssh!.setKeyComments as unknown as FunctionReference<"mutation", "internal", Record<string, never>, number>;

test("a new account key's public key line ends with the comment jive.sh", async () => {
  const generated = await generateSshKey();
  const [algorithm, blob, comment, ...rest] = generated.publicKey.split(" ");
  expect({ algorithm, comment, rest }).toEqual({ algorithm: "ssh-ed25519", comment: SSH_KEY_COMMENT, rest: [] });
  expect(blob!.length).toBeGreaterThan(0);
  expect(SSH_KEY_COMMENT).toBe("jive.sh");
});

test("publicKeyWithComment keeps the algorithm and key blob and replaces only the comment", () => {
  for (const { name, line } of [
    { name: "a username comment", line: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFake old-handle@jive.sh" },
    { name: "no comment", line: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFake" },
    { name: "a comment with spaces", line: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFake two words" },
  ]) expect({ name, rewritten: publicKeyWithComment(line) }).toEqual({ name, rewritten: Option.some("ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFake jive.sh") });
  expect(publicKeyWithComment("not-a-key")).toEqual(Option.none());
});

test("the deploy rewrites every stored key line's comment to jive.sh once, keeping each key, and leaves other fields alone", async () => {
  const t = convexTest(schema, { "../convex/_generated/api.js": () => import("../convex/_generated/api.js") });
  t.registerComponent("accountKeys", accountKeysSchema, {
    "../convex/components/accountKeys/_generated/server.ts": () => import("../convex/components/accountKeys/_generated/server"),
    "../convex/components/accountKeys/_generated/api.ts": () => import("../convex/components/accountKeys/_generated/api"),
    "../convex/components/accountKeys/ssh.ts": () => import("../convex/components/accountKeys/ssh"),
    "../convex/components/accountKeys/fixture.ts": async () => keyFixture,
  });
  const old = await generateSshKey();
  const [algorithm, blob] = old.publicKey.split(" ");
  const row = (accountId: string, publicKey: string) => ({ accountId, publicKey, sealedPrivateKey: "unused.unused", keyVersion: 1, createdAt: 1 });
  await t.mutation(fixture("insert") as FunctionReference<"mutation", "internal">, { value: row("old-account", `${algorithm} ${blob} old-handle@jive.sh`) });
  await t.mutation(fixture("insert") as FunctionReference<"mutation", "internal">, { value: row("new-account", old.publicKey) });

  expect(await t.mutation(setKeyComments, {})).toBe(1);
  expect(await t.query(fixture("publicKeys") as FunctionReference<"query", "internal">, {})).toEqual([`${algorithm} ${blob} jive.sh`, old.publicKey]);
  expect(await t.mutation(setKeyComments, {})).toBe(0);
});
