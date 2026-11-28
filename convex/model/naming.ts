import friendlyWords from "friendly-words";
import { fromBase64Url } from "./tokens";

/**
 * Three words (adjective, adjective, noun) drawn from the leading five bytes of `bytes`: 11, 11 and 12 bit windows
 * over bytes 0 to 4, modulo the word lists, the derivation @jive-sh/app used and ozy-cli uses for passkey credential
 * ids.
 */
function wordTripleOf(bytes: ArrayLike<number>): string {
  const [b0, b1, b2, b3, b4] = Array.from({ length: 5 }, (_unused, index) => bytes[index] ?? 0) as [number, number, number, number, number];
  const { predicates, objects } = friendlyWords;
  return [
    predicates[((b0 << 3) | (b1 >> 5)) % predicates.length],
    predicates[(((b1 & 0x1f) << 6) | (b2 >> 2)) % predicates.length],
    objects[(((b2 & 0x3) << 10) | (b3 << 2) | (b4 >> 6)) % objects.length],
  ].join("-");
}

/**
 * An account's handle, from the leading bytes of its WebAuthn user id. Not unique by itself; registration draws
 * another id when a handle is taken.
 */
export function usernameFor(webAuthnUserId: string): string {
  const hex = webAuthnUserId.replaceAll("-", "");
  return wordTripleOf(Array.from({ length: 5 }, (_unused, index) => {
    const byte = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
    return Number.isNaN(byte) ? 0 : byte;
  }));
}

/**
 * A machine key's name, from the SHA-256 of its public key, shown beside the machine's nickname so a machine that
 * copies a trusted machine's nickname still shows another key name (Alex, 2026-11-28: "we should show the name
 * generated from the pubkey too"). About 34 bits: someone could make a key whose name matches, but trust follows the
 * whole public key, so such a machine still shows as untrusted.
 */
export async function machineKeyNameOf(publicKey: string): Promise<string> {
  return wordTripleOf(new Uint8Array(await crypto.subtle.digest("SHA-256", fromBase64Url(publicKey))));
}
