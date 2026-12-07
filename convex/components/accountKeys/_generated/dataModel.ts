/* eslint-disable */
/**
 * Generated data model types.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type {
  DocumentByName,
  TableNamesInDataModel,
  SystemTableNames,
  AnyDataModel,
} from "convex/server";
import type { GenericId } from "convex/values";

/**
 * A type describing your Convex data model.
 *
 * This type includes information about what tables you have, the type of
 * documents stored in those tables, and the indexes defined on them.
 *
 * This type is used to parameterize methods like `queryGeneric` and
 * `mutationGeneric` to make them type-safe.
 */

export type DataModel = {
  accessTokenSigningKeys: {
    document: {
      createdAt: number;
      keyId: string;
      keyVersion: number;
      publicKey: {
        alg: "ES256";
        crv: "P-256";
        kid: string;
        kty: "EC";
        use: "sig";
        x: string;
        y: string;
      };
      sealed: string;
      _id: Id<"accessTokenSigningKeys">;
      _creationTime: number;
    };
    fieldPaths:
      | "_creationTime"
      | "_id"
      | "createdAt"
      | "keyId"
      | "keyVersion"
      | "publicKey"
      | "publicKey.alg"
      | "publicKey.crv"
      | "publicKey.kid"
      | "publicKey.kty"
      | "publicKey.use"
      | "publicKey.x"
      | "publicKey.y"
      | "sealed";
    indexes: {
      by_id: ["_id"];
      by_creation_time: ["_creationTime"];
    };
    searchIndexes: {};
    vectorIndexes: {};
  };
  convexServerCredentials: {
    document: {
      keyVersion: number;
      organizationId: string;
      sealedCredential: string;
      _id: Id<"convexServerCredentials">;
      _creationTime: number;
    };
    fieldPaths:
      | "_creationTime"
      | "_id"
      | "keyVersion"
      | "organizationId"
      | "sealedCredential";
    indexes: {
      by_id: ["_id"];
      by_creation_time: ["_creationTime"];
      by_organization: ["organizationId", "_creationTime"];
    };
    searchIndexes: {};
    vectorIndexes: {};
  };
  npmConnections: {
    document: {
      connector: "npm";
      createdAt: number;
      keyVersion: number;
      organizationId: string;
      passkeyId?: string;
      passkeyRegistered: boolean;
      sealedToken: string;
      _id: Id<"npmConnections">;
      _creationTime: number;
    };
    fieldPaths:
      | "_creationTime"
      | "_id"
      | "connector"
      | "createdAt"
      | "keyVersion"
      | "organizationId"
      | "passkeyId"
      | "passkeyRegistered"
      | "sealedToken";
    indexes: {
      by_id: ["_id"];
      by_creation_time: ["_creationTime"];
      by_organization_and_connector: [
        "organizationId",
        "connector",
        "_creationTime",
      ];
    };
    searchIndexes: {};
    vectorIndexes: {};
  };
  orgPasskeys: {
    document: {
      createdAt: number;
      credentialId: string;
      keyVersion: number;
      organizationId: string;
      passkeyId: string;
      publicKeySpki: string;
      rpId: string;
      sealedPrivateKey: string;
      _id: Id<"orgPasskeys">;
      _creationTime: number;
    };
    fieldPaths:
      | "_creationTime"
      | "_id"
      | "createdAt"
      | "credentialId"
      | "keyVersion"
      | "organizationId"
      | "passkeyId"
      | "publicKeySpki"
      | "rpId"
      | "sealedPrivateKey";
    indexes: {
      by_id: ["_id"];
      by_creation_time: ["_creationTime"];
      by_organization_and_rp: ["organizationId", "rpId", "_creationTime"];
      by_passkey: ["passkeyId", "_creationTime"];
    };
    searchIndexes: {};
    vectorIndexes: {};
  };
  signingPasskeys: {
    document: {
      connector: "npm";
      createdAt: number;
      createdByAccountId?: string;
      credentialId: string;
      keyVersion: number;
      organizationId: string;
      publicKeySpki: string;
      sealedPrivateKey: string;
      _id: Id<"signingPasskeys">;
      _creationTime: number;
    };
    fieldPaths:
      | "_creationTime"
      | "_id"
      | "connector"
      | "createdAt"
      | "createdByAccountId"
      | "credentialId"
      | "keyVersion"
      | "organizationId"
      | "publicKeySpki"
      | "sealedPrivateKey";
    indexes: {
      by_id: ["_id"];
      by_creation_time: ["_creationTime"];
      by_organization_and_connector: [
        "organizationId",
        "connector",
        "_creationTime",
      ];
    };
    searchIndexes: {};
    vectorIndexes: {};
  };
  sshKeys: {
    document: {
      accountId: string;
      createdAt: number;
      keyVersion: number;
      publicKey: string;
      sealedPrivateKey: string;
      _id: Id<"sshKeys">;
      _creationTime: number;
    };
    fieldPaths:
      | "_creationTime"
      | "_id"
      | "accountId"
      | "createdAt"
      | "keyVersion"
      | "publicKey"
      | "sealedPrivateKey";
    indexes: {
      by_id: ["_id"];
      by_creation_time: ["_creationTime"];
      by_account: ["accountId", "_creationTime"];
    };
    searchIndexes: {};
    vectorIndexes: {};
  };
  workerSigningKeys: {
    document: {
      keyId: string;
      keyVersion: number;
      organization: string;
      organizationId: string;
      publicKey: {
        alg: "ES256";
        crv: "P-256";
        kid: string;
        kty: "EC";
        use: "sig";
        x: string;
        y: string;
      };
      sealed: string;
      _id: Id<"workerSigningKeys">;
      _creationTime: number;
    };
    fieldPaths:
      | "_creationTime"
      | "_id"
      | "keyId"
      | "keyVersion"
      | "organization"
      | "organizationId"
      | "publicKey"
      | "publicKey.alg"
      | "publicKey.crv"
      | "publicKey.kid"
      | "publicKey.kty"
      | "publicKey.use"
      | "publicKey.x"
      | "publicKey.y"
      | "sealed";
    indexes: {
      by_id: ["_id"];
      by_creation_time: ["_creationTime"];
      by_organization: ["organizationId", "_creationTime"];
    };
    searchIndexes: {};
    vectorIndexes: {};
  };
};

/**
 * The names of all of your Convex tables.
 */
export type TableNames = TableNamesInDataModel<DataModel>;

/**
 * The type of a document stored in Convex.
 *
 * @typeParam TableName - A string literal type of the table name (like "users").
 */
export type Doc<TableName extends TableNames> = DocumentByName<
  DataModel,
  TableName
>;

/**
 * An identifier for a document in Convex.
 *
 * Convex documents are uniquely identified by their `Id`, which is accessible
 * on the `_id` field. To learn more, see [Document IDs](https://docs.convex.dev/using/document-ids).
 *
 * Documents can be loaded using `db.get(tableName, id)` in query and mutation functions.
 *
 * IDs are just strings at runtime, but this type can be used to distinguish them from other
 * strings when type checking.
 *
 * @typeParam TableName - A string literal type of the table name (like "users").
 */
export type Id<TableName extends TableNames | SystemTableNames> =
  GenericId<TableName>;
