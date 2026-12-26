import { Array as Arr, Option, pipe } from "effect";
import friendlyWords from "friendly-words";
import { fromBase64Url } from "./tokens";

/** The word at `index` of a list, wrapping round its end. */
const wordAt = (words: ReadonlyArray<string>, index: number): string => Option.getOrThrow(Arr.get(words, index % words.length));

/**
 * Three words (adjective, adjective, noun) drawn from the leading five bytes of `bytes`: 11, 11 and 12 bit windows
 * over bytes 0 to 4, modulo the word lists, the derivation @jive-sh/app used and ozy-cli uses for passkey credential
 * ids. A byte that isn't there counts as 0.
 */
function wordTripleOf(bytes: ReadonlyArray<number>): string {
  const byteAt = (index: number) =>
    pipe(
      Arr.get(bytes, index),
      Option.getOrElse(() => 0),
    );
  const { predicates, objects } = friendlyWords;
  return [
    wordAt(predicates, (byteAt(0) << 3) | (byteAt(1) >> 5)),
    wordAt(predicates, ((byteAt(1) & 0x1f) << 6) | (byteAt(2) >> 2)),
    wordAt(objects, ((byteAt(2) & 0x3) << 10) | (byteAt(3) << 2) | (byteAt(4) >> 6)),
  ].join("-");
}

/**
 * An account's handle, from the leading bytes of its WebAuthn user id. Not unique by itself; registration draws
 * another id when a handle is taken. Two characters that aren't hexadecimal count as 0.
 */
export function usernameFor(webAuthnUserId: string): string {
  const hex = webAuthnUserId.replaceAll("-", "");
  return wordTripleOf(
    Array.from({ length: 5 }, (_unused, index) => {
      const byte = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
      return Number.isNaN(byte) ? 0 : byte;
    }),
  );
}

/**
 * A machine key's name, from the SHA-256 of its public key, shown beside the machine's nickname so a machine that
 * copies a trusted machine's nickname still shows another key name (Alex, 2026-11-28: "we should show the name
 * generated from the pubkey too"). About 34 bits: someone could make a key whose name matches, but trust follows the
 * whole public key, so such a machine still shows as untrusted.
 */
export async function machineKeyNameOf(publicKey: string): Promise<string> {
  return wordTripleOf([...new Uint8Array(await crypto.subtle.digest("SHA-256", fromBase64Url(publicKey)))]);
}
