import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

/**
 * The component's own tables. Account and organization ids are the installing app's ids, stored as strings: a
 * component cannot reference the app's tables. The app resolves a session or a code repository, then passes the id.
 */
export default defineSchema({
  /**
   * Jive stores one ES256 key for billing access tokens, created on the first request.
   * `sealed` holds `{ keyId, privateKey }` (PKCS#8, base64url),
   * AES-256-GCM sealed under `CONNECTION_KEY` version `keyVersion`.
   */
  accessTokenSigningKeys: defineTable({
    keyId: v.string(),
    keyVersion: v.number(),
    sealed: v.string(),
    publicKey: v.object({
      kty: v.literal("EC"),
      crv: v.literal("P-256"),
      x: v.string(),
      y: v.string(),
      alg: v.literal("ES256"),
      use: v.literal("sig"),
      kid: v.string(),
    }),
    createdAt: v.number(),
  }),
  /**
   * The admin key of the organization's self-hosted Convex server (`convexServer.ts`), sealed like a key. One per
   * organization; a managed server has none stored.
   */
  convexServerCredentials: defineTable({
    organizationId: v.string(),
    sealedCredential: v.string(),
    keyVersion: v.number(),
  }).index("by_organization", ["organizationId"]),

  /**
   * The organization's npm connection: the connector's account, a token from one npm login, sealed like a key.
   * One per organization. `passkeyRegistered` and `passkeyId` are retained for existing rows; org signing passkeys
   * now live on each organization's own Convex server.
   */
  npmConnections: defineTable({
    organizationId: v.string(),
    connector: v.literal("npm"),
    sealedToken: v.string(),
    keyVersion: v.number(),
    passkeyRegistered: v.boolean(),
    /** Legacy field retained for existing rows. */
    passkeyId: v.optional(v.string()),
    createdAt: v.number(),
  }).index("by_organization_and_connector", ["organizationId", "connector"]),
});
