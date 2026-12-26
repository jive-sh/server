import { Effect } from "effect";
import { seal, type ConnectionKey } from "../convex/model/sealing";
import { toBase64Url } from "../convex/model/tokens";
import type { WorkerSigningKey } from "../convex/model/workerSigningKey";
import { publicCoordinatesOf } from "./support/publicCoordinates";

export async function workerSigningFixture(organization: string, sealingKey: ConnectionKey): Promise<WorkerSigningKey> {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const { x, y } = await publicCoordinatesOf(pair.publicKey);
  const keyId = crypto.randomUUID();
  const privateKey = await crypto.subtle.exportKey("pkcs8", pair.privateKey);
  const sealed = await Effect.runPromise(seal(sealingKey, JSON.stringify({ organization, keyId, privateKey: toBase64Url(new Uint8Array(privateKey)) })));
  return { organization, keyId, keyVersion: sealingKey.version, sealed, publicKey: { kty: "EC", crv: "P-256", x, y, alg: "ES256", use: "sig", kid: keyId } };
}
