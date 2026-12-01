import { fromBase64Url } from "./tokens";

/**
 * A machine's key: an ECDSA P-256 pair `jive-daemon` creates on first start, whose private half never leaves the
 * machine (the Secure Enclave on a Mac where available, otherwise an owner-only file). A request proves the machine
 * by signing one of these messages with SHA-256; the signature is the raw `r‖s` (64 bytes), base64url.
 *
 * - Opening a request signs `openMessage`, whose time must be within `OPEN_SIGNATURE_WINDOW_MS` of the server's, so a
 *   copied signature soon stops opening requests.
 * - Claiming signs `claimMessage` with the request's id, so only the machine that opened a request gets its session,
 *   even if someone else learned the claim secret or copied the opening signature.
 */

export const OPEN_SIGNATURE_WINDOW_MS = 5 * 60 * 1000;

export const openMessage = (input: { readonly publicKey: string; readonly signedAt: number }): string =>
  `jive-sign-in-open\n${input.publicKey}\n${input.signedAt}`;

/**
 * A computer reporting itself over a session it already has signs the session too, so a signature seen elsewhere names no
 * other session's computer, and the name it goes by, so that can't be changed on the way.
 */
export const checkInMessage = (input: { readonly publicKey: string; readonly signedAt: number; readonly sessionTokenHash: string; readonly keyStorage: string; readonly osName: string; readonly renew?: true }): string =>
  `${input.renew === true ? "jive-device-check-in-renew" : "jive-device-check-in"}\n${input.publicKey}\n${input.signedAt}\n${input.sessionTokenHash}\n${input.keyStorage}\n${input.osName}`;

export const claimMessage = (requestId: string): string => `jive-sign-in-claim\n${requestId}`;

/** Whether `signature` is the key's signature of `message`; false for a malformed key or signature as well. */
export async function verifyMachineSignature(input: { readonly publicKey: string; readonly message: string; readonly signature: string }): Promise<boolean> {
  try {
    const key = await crypto.subtle.importKey("raw", fromBase64Url(input.publicKey), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    return await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, fromBase64Url(input.signature), new TextEncoder().encode(input.message));
  } catch {
    return false;
  }
}
