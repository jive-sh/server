/**
 * A passkey in software: a P-256 key pair answering WebAuthn ceremonies with the exact bytes a browser and
 * authenticator produce (attestation "none", user present and verified), so the server's real verification runs.
 * Only what the tests need: one credential, `ES256`, no extensions.
 */
import { Array as Arr, Option, Schema, String as Str } from "effect";
import { publicCoordinatesOf } from "./publicCoordinates";
import { optionalField } from "../../convex/model/optionalField";

type Cbor = number | string | Uint8Array | ReadonlyMap<Cbor, Cbor> | { readonly [key: string]: Cbor };

/** Minimal canonical-enough CBOR: unsigned and negative ints, byte and text strings, maps. */
function encodeCbor(value: Cbor): Uint8Array {
  const head = (major: number, length: number): Array<number> => {
    if (length < 24) return [(major << 5) | length];
    if (length < 0x100) return [(major << 5) | 24, length];
    if (length < 0x10000) return [(major << 5) | 25, length >> 8, length & 0xff];
    throw new Error("too long for this encoder");
  };
  if (typeof value === "number") return Uint8Array.from(value >= 0 ? head(0, value) : head(1, -1 - value));
  if (typeof value === "string") {
    const bytes = new TextEncoder().encode(value);
    return Uint8Array.from([...head(3, bytes.length), ...bytes]);
  }
  if (value instanceof Uint8Array) return Uint8Array.from([...head(2, value.length), ...value]);
  const entries: ReadonlyArray<readonly [Cbor, Cbor]> = value instanceof Map ? [...value.entries()] : Object.entries(value);
  return Uint8Array.from([...head(5, entries.length), ...entries.flatMap(([key, item]) => [...encodeCbor(key), ...encodeCbor(item)])]);
}

const base64Url = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64url");
const sha256 = async (bytes: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> => new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
const concat = (...parts: ReadonlyArray<Uint8Array>): Uint8Array<ArrayBuffer> => Uint8Array.from(parts.flatMap((part) => [...part]));

/** Web Crypto signs ECDSA as raw r||s; WebAuthn carries it DER-encoded. */
function derSignature(raw: Uint8Array): Uint8Array {
  const integer = (bytes: Uint8Array): Uint8Array => {
    let start = 0;
    while (start < bytes.length - 1 && Option.contains(Arr.get([...bytes], start), 0)) start += 1;
    const trimmed = bytes.slice(start);
    const readsAsNegative = Option.exists(Arr.head([...trimmed]), (first) => first >= 0x80);
    return readsAsNegative ? Uint8Array.from([0x02, trimmed.length + 1, 0, ...trimmed]) : Uint8Array.from([0x02, trimmed.length, ...trimmed]);
  };
  const body = concat(integer(raw.slice(0, 32)), integer(raw.slice(32)));
  return Uint8Array.from([0x30, body.length, ...body]);
}

export interface SoftwarePasskey {
  readonly credentialId: string;
  /** The COSE public key, base64url: what the server stores for this passkey. */
  readonly publicKey: string;
  /** The browser's `navigator.credentials.create` result, as `@simplewebauthn/browser` serializes it. */
  register(options: unknown): Promise<unknown>;
  /** The browser's `navigator.credentials.get` result for these options. */
  signIn(options: unknown): Promise<unknown>;
  /** The same passkey, answering for another page or app than the relying party's own website. */
  from(origin: string): SoftwarePasskey;
}

const decodeCreation = Schema.decodeUnknownSync(Schema.Struct({ challenge: Schema.String, user: Schema.Struct({ id: Schema.String }) }));
const decodeRequest = Schema.decodeUnknownSync(Schema.Struct({ challenge: Schema.String }));

/** The challenge of a passkey prompt, whose options the server sends as they are for the browser. */
export const challengeIn = (options: unknown): string => decodeRequest(options).challenge;

/** `verifiesPerson: false` makes one that only notices somebody touched it, which no ceremony here accepts. */
export async function createSoftwarePasskey(relyingPartyId: string, { verifiesPerson } = { verifiesPerson: true }): Promise<SoftwarePasskey> {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const { x, y } = await publicCoordinatesOf(pair.publicKey);
  const coseKey = encodeCbor(
    new Map<Cbor, Cbor>([
      [1, 2],
      [3, -7],
      [-1, 1],
      [-2, new Uint8Array(Buffer.from(x, "base64url"))],
      [-3, new Uint8Array(Buffer.from(y, "base64url"))],
    ]),
  );
  const rawId = crypto.getRandomValues(new Uint8Array(16));
  const credentialId = base64Url(rawId);
  const rpIdHash = await sha256(new TextEncoder().encode(relyingPartyId));
  // User present (0x01) and user verified (0x04); 0x40 marks attested credential data.
  const userPresence = verifiesPerson ? 0x05 : 0x01;
  /** The account it was made for, which an assertion names; none before it is registered. */
  let maybeUserHandle: Option.Option<string> = Option.none();

  const clientData = (type: string, challenge: string, origin: string) =>
    new TextEncoder().encode(JSON.stringify({ type, challenge, origin, crossOrigin: false }));

  const answeringFrom = (origin: string): SoftwarePasskey => ({
    credentialId,
    publicKey: base64Url(coseKey),
    from: answeringFrom,
    async register(options) {
      const { challenge, user } = decodeCreation(options);
      maybeUserHandle = Option.filter(Option.some(user.id), Str.isNonEmpty);
      const authData = concat(
        rpIdHash,
        Uint8Array.from([userPresence | 0x40, 0, 0, 0, 0]),
        new Uint8Array(16),
        Uint8Array.from([0, rawId.length]),
        rawId,
        coseKey,
      );
      return {
        id: credentialId,
        rawId: credentialId,
        type: "public-key",
        response: {
          clientDataJSON: base64Url(clientData("webauthn.create", challenge, origin)),
          attestationObject: base64Url(encodeCbor({ fmt: "none", attStmt: new Map(), authData })),
          transports: ["internal"],
        },
        clientExtensionResults: {},
        authenticatorAttachment: "platform",
      };
    },
    async signIn(options) {
      const authData = concat(rpIdHash, Uint8Array.from([userPresence, 0, 0, 0, 0]));
      const clientDataJSON = clientData("webauthn.get", challengeIn(options), origin);
      const signed = concat(authData, await sha256(clientDataJSON));
      const raw = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.privateKey, signed));
      return {
        id: credentialId,
        rawId: credentialId,
        type: "public-key",
        response: {
          authenticatorData: base64Url(authData),
          clientDataJSON: base64Url(clientDataJSON),
          signature: base64Url(derSignature(raw)),
          ...optionalField("userHandle", maybeUserHandle),
        },
        clientExtensionResults: {},
        authenticatorAttachment: "platform",
      };
    },
  });
  return answeringFrom(`https://${relyingPartyId}`);
}
