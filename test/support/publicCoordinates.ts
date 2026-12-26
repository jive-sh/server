import { Schema } from "effect";

const Coordinates = Schema.decodeUnknownSync(Schema.Struct({ x: Schema.String, y: Schema.String }));

/** A P-256 public key's coordinates, base64url, as its JWK gives them. */
export const publicCoordinatesOf = async (publicKey: CryptoKey) => Coordinates(await crypto.subtle.exportKey("jwk", publicKey));
