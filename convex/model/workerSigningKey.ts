import { Effect } from 'effect';
import { open, type ConnectionKey } from './sealing';
import { fromBase64Url, toBase64Url } from './tokens';

export interface WorkerSigningKey {
  readonly organization: string;
  readonly keyId: string;
  readonly keyVersion: number;
  readonly sealed: string;
  readonly publicKey: { readonly kty: 'EC'; readonly crv: 'P-256'; readonly x: string; readonly y: string; readonly alg: 'ES256'; readonly use: 'sig'; readonly kid: string };
}

const algorithm = { name: 'ECDSA', namedCurve: 'P-256' };
const encode = (value: unknown) => toBase64Url(new TextEncoder().encode(JSON.stringify(value)));

/** Signs only worker claims supplied by the server after authorizing the caller and device. */
export const signWorkerToken = (input: {
  readonly activeKey: WorkerSigningKey | null;
  readonly sealingKey: ConnectionKey;
  readonly organization: string;
  readonly account: string;
  readonly device: string;
  readonly deviceName: string;
  readonly purpose: 'work' | 'intake';
  readonly now: number;
  readonly sessionExpiresAt?: number;
}) => Effect.gen(function* () {
  const { activeKey, sealingKey, organization, device, deviceName, purpose } = input;
  if (activeKey === null || activeKey.organization !== organization || activeKey.keyVersion !== sealingKey.version) {
    return yield* Effect.fail(new Error('No active worker signing key for this organization'));
  }
  const payload = yield* open(sealingKey, activeKey.sealed);
  const iat = Math.floor(input.now / 1000);
  const exp = Math.min(iat + 600, Math.floor((input.sessionExpiresAt ?? Infinity) / 1000));
  if (exp <= iat) return yield* Effect.fail(new Error('Worker session expired'));
  const workflows = purpose === 'work' ? ['skillRefinement', 'skillRefinementRetries'] : ['skillRefinement'];
  const unsigned = encode({ alg: 'ES256', typ: 'JWT', kid: activeKey.keyId }) + '.' + encode({
    iss: 'https://api.jive.sh', aud: 'jive-organization:' + organization, sub: input.account, iat, exp, organization, device, deviceName, purpose, workflows,
  });
  return yield* Effect.tryPromise({
    try: async () => {
      const stored = JSON.parse(payload);
      if (stored.organization !== organization || stored.keyId !== activeKey.keyId) throw new Error('Worker signing key does not match its record');
      const key = await crypto.subtle.importKey('pkcs8', fromBase64Url(stored.privateKey), algorithm, false, ['sign']);
      const signature = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, new TextEncoder().encode(unsigned));
      return { token: unsigned + '.' + toBase64Url(new Uint8Array(signature)), expiresAt: exp * 1000 };
    },
    catch: () => new Error('Worker token could not be signed'),
  });
});
