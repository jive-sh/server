import { Data, Effect, Option, Result, pipe } from "effect";
import { fromBase64, fromBase64Url, toBase64Url } from "./tokens";

/**
 * Credentials at rest, sealed the way @jive-sh/app's Cloudflare backend sealed connection payloads: AES-256-GCM with a fresh 12-byte nonce per message, stored as `<nonce>.<ciphertext>`
 * base64url beside the version of the key that sealed it, so the key can rotate. Web Crypto only, which Convex's
 * default runtime has.
 */

/** `CONNECTION_KEY` is missing or malformed. Never carries the key. */
export class ConnectionKeyUnusable extends Data.TaggedError("ConnectionKeyUnusable")<{ readonly reason: string }> {
  override get message(): string {
    return `CONNECTION_KEY is unusable: ${this.reason}`;
  }
}

/** A sealed value could not be opened: tampered with, or sealed under another key. Deliberately no more specific. */
export class SealedValueUnreadable extends Data.TaggedError("SealedValueUnreadable") {
  override get message(): string {
    return "a sealed credential could not be opened with CONNECTION_KEY";
  }
}

export interface ConnectionKey {
  readonly version: number;
  readonly key: Uint8Array<ArrayBuffer>;
}

const NONCE_BYTES = 12;

/** Parses `<version>:<base64 32-byte key>`, the form jive-abstract-backend-convex generates (`prefix: "1:"`). */
export function parseConnectionKey(maybeValue: Option.Option<string>): Effect.Effect<ConnectionKey, ConnectionKeyUnusable> {
  return Effect.gen(function* () {
    const { value, separator } = yield* pipe(
      Option.map(maybeValue, (value) => ({ value, separator: value.indexOf(":") })),
      Option.filter(({ separator }) => separator > 0),
      Option.match({ onNone: () => Effect.fail(new ConnectionKeyUnusable({ reason: "expected <version>:<base64 key>" })), onSome: Effect.succeed }),
    );
    const version = Number(value.slice(0, separator));
    const key = yield* Effect.fromResult(
      Result.try({
        try: () => fromBase64(value.slice(separator + 1)),
        catch: () => new ConnectionKeyUnusable({ reason: "the key is not base64" }),
      }),
    );
    if (!Number.isInteger(version) || version < 1 || key.byteLength !== 32) {
      return yield* new ConnectionKeyUnusable({ reason: "expected a version from 1 and a 32-byte key" });
    }
    return { version, key };
  });
}

/** The deployment's own `CONNECTION_KEY`. */
export const deploymentKey = (): Effect.Effect<ConnectionKey, ConnectionKeyUnusable> =>
  parseConnectionKey(Option.fromUndefinedOr(process.env["CONNECTION_KEY"]));

function importKey(key: Uint8Array<ArrayBuffer>, usage: "encrypt" | "decrypt"): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", key, { name: "AES-GCM" }, false, [usage]);
}

export function seal(key: ConnectionKey, plaintext: string): Effect.Effect<string> {
  return Effect.promise(async () => {
    const nonce = crypto.getRandomValues(new Uint8Array(NONCE_BYTES));
    const ciphertext = new Uint8Array(
      await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, await importKey(key.key, "encrypt"), new TextEncoder().encode(plaintext)),
    );
    return `${toBase64Url(nonce)}.${toBase64Url(ciphertext)}`;
  });
}

export function open(key: ConnectionKey, sealed: string): Effect.Effect<string, SealedValueUnreadable> {
  const separator = sealed.indexOf(".");
  if (separator < 0 || sealed.includes(".", separator + 1)) return Effect.fail(new SealedValueUnreadable());
  return Effect.tryPromise({
    try: async () =>
      new TextDecoder().decode(
        await crypto.subtle.decrypt(
          { name: "AES-GCM", iv: fromBase64Url(sealed.slice(0, separator)) },
          await importKey(key.key, "decrypt"),
          fromBase64Url(sealed.slice(separator + 1)),
        ),
      ),
    catch: () => new SealedValueUnreadable(),
  });
}

/** A value was sealed under another version of `CONNECTION_KEY` than the deployment holds. */
export class SealedUnderOtherKeyVersion extends Data.TaggedError("SealedUnderOtherKeyVersion")<{
  readonly sealedVersion: number;
  readonly deploymentVersion: number;
}> {
  override get message(): string {
    return `a credential is sealed under CONNECTION_KEY version ${this.sealedVersion}, but the deployment holds version ${this.deploymentVersion}`;
  }
}

/** A sealed value as stored: `<nonce>.<ciphertext>` beside the version of the key that sealed it. */
export interface SealedValue {
  readonly sealed: string;
  readonly keyVersion: number;
}

/** Seals under the deployment's own `CONNECTION_KEY`. */
export function sealWithDeploymentKey(plaintext: string): Effect.Effect<SealedValue, ConnectionKeyUnusable> {
  return Effect.gen(function* () {
    const key = yield* deploymentKey();
    return { sealed: yield* seal(key, plaintext), keyVersion: key.version };
  });
}

/** Opens a value sealed under the deployment's own `CONNECTION_KEY`. */
export function openWithDeploymentKey(value: SealedValue): Effect.Effect<string, ConnectionKeyUnusable | SealedUnderOtherKeyVersion | SealedValueUnreadable> {
  return Effect.gen(function* () {
    const key = yield* deploymentKey();
    if (key.version !== value.keyVersion) {
      return yield* new SealedUnderOtherKeyVersion({ sealedVersion: value.keyVersion, deploymentVersion: key.version });
    }
    return yield* open(key, value.sealed);
  });
}
