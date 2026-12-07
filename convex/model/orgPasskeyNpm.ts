import { open } from "jive-abstract-connector";

/**
 * `POST /org-passkey/npm`. The npm connector seals this body under the deployment's `CONNECTION_KEY`, binding
 * `npm-org-passkey:<organizationId>`. The plaintext is `{ organizationId, rpId, challenge, exp }`. `challenge` is
 * the WebAuthn bytes the keychain signs once with ECDSA SHA-256. The private key never leaves accountKeys.
 */

export const ORG_PASSKEY_NPM_PATH = "/org-passkey/npm";
const NPM_RP_ID = "www.npmjs.com";

export interface OrgPasskeySignRequest {
  readonly organizationId: string;
  readonly challenge: Uint8Array<ArrayBuffer>;
}

const fromBase64Url = (value: string): Uint8Array<ArrayBuffer> | undefined => {
  if (!/^[A-Za-z0-9_-]+$/.test(value) || value.length > 4096) return undefined;
  try {
    const base64 = value.replaceAll("-", "+").replaceAll("_", "/");
    const binary = atob(base64 + "=".repeat((4 - (base64.length % 4)) % 4));
    return Uint8Array.from(binary, (character) => character.charCodeAt(0));
  } catch {
    return undefined;
  }
};

/** The bytes to sign, or null when the seal, the binding, or the expiry does not check. */
export const readOrgPasskeyNpmRequest = async (
  body: unknown,
  connectionKey: string | undefined,
  now: number,
): Promise<OrgPasskeySignRequest | null> => {
  if (body === null || typeof body !== "object") return null;
  const record = body as Record<string, unknown>;
  const { organizationId, keyVersion, sealed } = record;
  if (typeof organizationId !== "string" || organizationId.length === 0 || organizationId.length > 200) return null;
  if (typeof keyVersion !== "number" || !Number.isInteger(keyVersion) || keyVersion < 1) return null;
  if (typeof sealed !== "string" || sealed.length < 8 || sealed.length > 8000) return null;
  const opened = await open(connectionKey, { keyVersion, sealed }, `npm-org-passkey:${organizationId}`);
  if (typeof opened === "string") return null;
  let payload: unknown;
  try {
    payload = JSON.parse(opened.plaintext);
  } catch {
    return null;
  }
  if (payload === null || typeof payload !== "object") return null;
  const fields = payload as Record<string, unknown>;
  if (fields.organizationId !== organizationId || fields.rpId !== NPM_RP_ID) return null;
  if (typeof fields.exp !== "number" || !Number.isSafeInteger(fields.exp) || fields.exp < now || fields.exp > now + 5 * 60_000) return null;
  if (typeof fields.challenge !== "string") return null;
  const challenge = fromBase64Url(fields.challenge);
  if (challenge === undefined || challenge.byteLength < 32 || challenge.byteLength > 256) return null;
  return { organizationId, challenge };
};
