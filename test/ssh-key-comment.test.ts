import { expect, test } from "bun:test";
import { Option } from "effect";
import { convexTest } from "convex-test";
import type { FunctionReference } from "convex/server";
import { v } from "convex/values";
import schema from "../convex/schema";
import accountKeysSchema from "../convex/components/accountKeys/schema";
import { mutation, query } from "../convex/components/accountKeys/_generated/server";
import { generateSshKey, publicKeyWithComment, SSH_KEY_COMMENT } from "../convex/components/accountKeys/sshKeys";
import { componentFunction, firstOf, nthOf } from "./support/calls";

/** An account key's public key line names no account: its comment is `jive.sh` (Alex, 2026-12-05). */

const keyFixture = {
  insert: mutation({ args: { value: v.any() }, handler: (ctx, { value }) => ctx.db.insert("sshKeys", value) }),
  publicKeys: query({ args: {}, handler: async (ctx) => (await ctx.db.query("sshKeys").collect()).map((key) => key.publicKey) }),
};
const insertKey: FunctionReference<"mutation", "internal"> = componentFunction("accountKeys", "fixture", "insert");
const publicKeys: FunctionReference<"query", "internal"> = componentFunction("accountKeys", "fixture", "publicKeys");
const setKeyComments: FunctionReference<"mutation", "internal", Record<string, never>, number> = componentFunction("accountKeys", "ssh", "setKeyComments");

test("a new account key's public key line ends with the comment jive.sh", async () => {
  const generated = await generateSshKey();
  const parts = generated.publicKey.split(" ");
  expect(parts).toEqual(["ssh-ed25519", expect.any(String), SSH_KEY_COMMENT]);
  expect(nthOf(parts, 1).length).toBeGreaterThan(0);
  expect(SSH_KEY_COMMENT).toBe("jive.sh");
});

test("publicKeyWithComment keeps the algorithm and key blob and replaces only the comment", () => {
  for (const { name, line } of [
    { name: "a username comment", line: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFake old-handle@jive.sh" },
    { name: "no comment", line: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFake" },
    { name: "a comment with spaces", line: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFake two words" },
  ])
    expect({ name, rewritten: publicKeyWithComment(line) }).toEqual({ name, rewritten: Option.some("ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFake jive.sh") });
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
  const listed2 = old.publicKey.split(" ");
  const algorithm = firstOf(listed2);
  const blob = nthOf(listed2, 1);
  const row = (accountId: string, publicKey: string) => ({ accountId, publicKey, sealedPrivateKey: "unused.unused", keyVersion: 1, createdAt: 1 });
  await t.mutation(insertKey, { value: row("old-account", `${algorithm} ${blob} old-handle@jive.sh`) });
  await t.mutation(insertKey, { value: row("new-account", old.publicKey) });

  expect(await t.mutation(setKeyComments, {})).toBe(1);
  expect(await t.query(publicKeys, {})).toEqual([`${algorithm} ${blob} jive.sh`, old.publicKey]);
  expect(await t.mutation(setKeyComments, {})).toBe(0);
});
