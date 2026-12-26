import { Effect, Option, Schema } from "effect";
import { JIVE_TOKEN_ISSUER, signEs256Jwt } from "./es256Jwt";
import { open, type ConnectionKey } from "./sealing";

/**
 * The token the app sends an organization's own Convex server (`organizations:accessToken`): who the caller is, which
 * organization, and the role their membership gives them, read when it is signed. It is signed with Jive's one access
 * token key (`accountKeys.accessTokenSigningKeys`), never an organization's worker key. The organization's server trusts
 * it through `customJwt` with these values (a default Alex didn't pick: design `org-owns-components.md`):
 * - `issuer`: `JIVE_TOKEN_ISSUER`;
 * - `jwks`: this server's `GET /.well-known/jwks.json` on its `.convex.site` address;
 * - `algorithm`: `ES256`;
 * - `applicationID`: `organizationAccessAudience(<name>)`.
 * A worker token carries `aud` `jive-organization:<name>` and `typ` `JWT`, so it never passes as this token, nor this as one.
 */
export const ORGANIZATION_ACCESS_TOKEN_TYPE = "jive-organization-access+jwt";
export const ORGANIZATION_ACCESS_TOKEN_SECONDS = 600;
const DEVICE_ACCESS_TOKEN_SECONDS = 180;
export const organizationAccessAudience = (organization: string) => "jive-organization-access:" + organization;

/** The access token key as `accountKeys.accessTokenSigningKey` keeps it. */
export interface AccessTokenSigningKey {
  readonly keyId: string;
  readonly keyVersion: number;
  readonly sealed: string;
}

const SealedKey = Schema.fromJsonString(Schema.Struct({ keyId: Schema.String, privateKey: Schema.String }));

/**
 * Signs `claims` with Jive's access token key, opened under `sealingKey`: the key behind every token a person's app
 * presents to an organization's server, this one and the billing organization's (`model/billingAccessToken.ts`).
 */
export const signWithAccessTokenKey = (input: {
  readonly signingKey: AccessTokenSigningKey;
  readonly sealingKey: ConnectionKey;
  readonly typ: string;
  readonly claims: Readonly<Record<string, unknown>>;
}) =>
  Effect.gen(function* () {
    const { signingKey, sealingKey } = input;
    if (signingKey.keyVersion !== sealingKey.version) return yield* Effect.fail(new Error("The access token key is sealed under another CONNECTION_KEY"));
    const payload = yield* open(sealingKey, signingKey.sealed);
    return yield* Effect.tryPromise({
      try: async () => {
        const stored = Schema.decodeUnknownSync(SealedKey)(payload);
        if (stored.keyId !== signingKey.keyId) throw new Error("The access token key does not match its record");
        return await signEs256Jwt({ privateKey: stored.privateKey, keyId: signingKey.keyId, typ: input.typ, claims: input.claims });
      },
      catch: () => new Error("Access token could not be signed"),
    });
  });

export const signOrganizationAccessToken = (input: {
  readonly signingKey: AccessTokenSigningKey;
  readonly sealingKey: ConnectionKey;
  readonly organization: string;
  readonly account: string;
  readonly role: "owner" | "member";
  readonly now: number;
  readonly sessionExpiresAt: number;
  /** The linked computer a device-bound token is for. */
  readonly maybeDevice: Option.Option<{ readonly id: string; readonly name: string; readonly publicKey: string }>;
}) =>
  Effect.gen(function* () {
    const { organization, role, maybeDevice } = input;
    const iat = Math.floor(input.now / 1000);
    const lifetime = Option.isSome(maybeDevice) ? DEVICE_ACCESS_TOKEN_SECONDS : ORGANIZATION_ACCESS_TOKEN_SECONDS;
    const exp = Math.min(iat + lifetime, Math.floor(input.sessionExpiresAt / 1000));
    if (exp <= iat) return yield* Effect.fail(new Error("Session expired"));
    const claims = {
      iss: JIVE_TOKEN_ISSUER,
      aud: organizationAccessAudience(organization),
      sub: input.account,
      iat,
      exp,
      organization,
      role,
      ...Option.match(maybeDevice, {
        onNone: () => ({}),
        onSome: ({ id, name, publicKey }) => ({ device: id, deviceName: name, devicePublicKey: publicKey, deviceExpiresAt: exp * 1000 }),
      }),
    };
    const token = yield* signWithAccessTokenKey({ signingKey: input.signingKey, sealingKey: input.sealingKey, typ: ORGANIZATION_ACCESS_TOKEN_TYPE, claims });
    return { token, expiresAt: exp * 1000 };
  });
