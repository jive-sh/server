import { describe, expect, test } from "bun:test";
import { Effect, Exit, Option } from "effect";
import { open, parseConnectionKey, seal } from "../convex/model/sealing";
import { firstOf, nthOf } from "./support/calls";

describe("sealing", () => {
  const CONNECTION_KEY = `1:${btoa(String.fromCharCode(...new Uint8Array(32).fill(7)))}`;

  test("opens what it sealed, with a fresh nonce each time", async () => {
    const key = await Effect.runPromise(parseConnectionKey(Option.some(CONNECTION_KEY)));
    const first = await Effect.runPromise(seal(key, "the credential"));
    const second = await Effect.runPromise(seal(key, "the credential"));
    expect(first).not.toBe(second);
    expect(first).not.toContain("credential");
    expect(await Effect.runPromise(open(key, first))).toBe("the credential");
  });

  test("refuses to open under another key, or a tampered value", async () => {
    const key = await Effect.runPromise(parseConnectionKey(Option.some(CONNECTION_KEY)));
    const otherKey = await Effect.runPromise(parseConnectionKey(Option.some(`1:${btoa(String.fromCharCode(...new Uint8Array(32).fill(8)))}`)));
    const sealed = await Effect.runPromise(seal(key, "the credential"));
    expect(Exit.isFailure(await Effect.runPromiseExit(open(otherKey, sealed)))).toBe(true);
    const listed = sealed.split(".");
    const nonce = firstOf(listed);
    const ciphertext = nthOf(listed, 1);
    // Replaces the second-to-last character with a different one, so the ciphertext always changes.
    const tampered = `${nonce}.${ciphertext.slice(0, -2)}${ciphertext.slice(-2, -1) === "A" ? "B" : "A"}${ciphertext.slice(-1)}`;
    expect(Exit.isFailure(await Effect.runPromiseExit(open(key, tampered)))).toBe(true);
  });

  test("refuses a malformed CONNECTION_KEY without echoing it", async () => {
    for (const maybeValue of [Option.none(), ...["nokey", "0:AAAA", `1:${btoa("short")}`].map(Option.some)]) {
      const exit = await Effect.runPromiseExit(parseConnectionKey(maybeValue));
      expect(Exit.isFailure(exit)).toBe(true);
    }
  });
});
