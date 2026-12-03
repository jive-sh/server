import { fromBase64Url, toBase64Url } from './tokens';

/** The `iss` of every token this server signs: worker tokens and organization access tokens. */
export const JIVE_TOKEN_ISSUER = 'https://api.jive.sh';

const encode = (value: unknown) => toBase64Url(new TextEncoder().encode(JSON.stringify(value)));

/** An ES256 JWT of `claims`, its header naming `keyId` and `typ`, signed with a P-256 PKCS#8 key given base64url. */
export async function signEs256Jwt(input: {
  readonly privateKey: string;
  readonly keyId: string;
  readonly typ: string;
  readonly claims: Readonly<Record<string, unknown>>;
}): Promise<string> {
  const unsigned = encode({ alg: 'ES256', typ: input.typ, kid: input.keyId }) + '.' + encode(input.claims);
  const key = await crypto.subtle.importKey('pkcs8', fromBase64Url(input.privateKey), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const signature = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, new TextEncoder().encode(unsigned));
  return unsigned + '.' + toBase64Url(new Uint8Array(signature));
}
