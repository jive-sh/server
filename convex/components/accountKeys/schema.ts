import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

/**
 * The component's own tables. Account and organization ids are the installing app's ids, stored as strings: a
 * component cannot reference the app's tables. The app resolves a session or a code repository, then passes the id.
 */
export default defineSchema({
  /** Only a separately authorized operation can populate these rows. Grant issuance is read-only. */
  workerSigningKeys: defineTable({
    organizationId: v.string(),
    organization: v.string(),
    keyId: v.string(),
    keyVersion: v.number(),
    sealed: v.string(),
    publicKey: v.object({ kty: v.literal("EC"), crv: v.literal("P-256"), x: v.string(), y: v.string(), alg: v.literal("ES256"), use: v.literal("sig"), kid: v.string() }),
  }).index("by_organization", ["organizationId"]),
  /**
   * Jive's one ES256 key for organization access tokens (`accessTokenSigningKey.ts`), apart from every worker key: at
   * most one row, created on the first token request. `sealed` holds `{ keyId, privateKey }` (PKCS#8, base64url),
   * AES-256-GCM sealed under `CONNECTION_KEY` version `keyVersion`.
   */
  accessTokenSigningKeys: defineTable({
    keyId: v.string(),
    keyVersion: v.number(),
    sealed: v.string(),
    publicKey: v.object({ kty: v.literal("EC"), crv: v.literal("P-256"), x: v.string(), y: v.string(), alg: v.literal("ES256"), use: v.literal("sig"), kid: v.string() }),
    createdAt: v.number(),
  }),
  /**
   * Retained legacy ciphertext and public metadata only. Keep the table and its validators
   * until separately authorized data retirement. No application function reads or writes these rows.
   */
  sshKeys: defineTable({
    accountId: v.string(),
    publicKey: v.string(),
    sealedPrivateKey: v.string(),
    keyVersion: v.number(),
    createdAt: v.number(),
  }).index("by_account", ["accountId"]),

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
   * One per organization. `passkeyRegistered` is set once npm has accepted the signing passkey beside it.
   */
  npmConnections: defineTable({
    organizationId: v.string(),
    connector: v.literal("npm"),
    sealedToken: v.string(),
    keyVersion: v.number(),
    passkeyRegistered: v.boolean(),
    /** The organization keychain's reference for www.npmjs.com, when that passkey exists. */
    passkeyId: v.optional(v.string()),
    createdAt: v.number(),
  }).index("by_organization_and_connector", ["organizationId", "connector"]),

  /**
   * The organization's keychain. One P-256 passkey per website (`rpId`), owned by the organization. `passkeyId` is
   * the reference a connector may hold. `publicKeySpki` is the SPKI, base64. `sealedPrivateKey` is the PKCS#8, sealed
   * like the token. The signature is raw ECDSA `r‖s`, not a WebAuthn assertion.
   */
  orgPasskeys: defineTable({
    organizationId: v.string(),
    rpId: v.string(),
    passkeyId: v.string(),
    credentialId: v.string(),
    publicKeySpki: v.string(),
    sealedPrivateKey: v.string(),
    keyVersion: v.number(),
    createdAt: v.number(),
  }).index("by_organization_and_rp", ["organizationId", "rpId"]).index("by_passkey", ["passkeyId"]),

  /**
   * The P-256 passkey registered on that npm account before the organization keychain. New passkeys are stored in
   * `orgPasskeys`. A row here is adopted into that table, and `createdByAccountId` is not copied: it does not decide
   * who may use the key.
   */
  signingPasskeys: defineTable({
    organizationId: v.string(),
    connector: v.literal("npm"),
    credentialId: v.string(),
    publicKeySpki: v.string(),
    sealedPrivateKey: v.string(),
    keyVersion: v.number(),
    createdAt: v.number(),
    /** Historical. The account whose session created the passkey. Not an authority over the organization keychain. */
    createdByAccountId: v.optional(v.string()),
  }).index("by_organization_and_connector", ["organizationId", "connector"]),
});
