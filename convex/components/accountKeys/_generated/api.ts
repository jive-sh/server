/* eslint-disable */
/**
 * Generated `api` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type { FunctionReference } from "convex/server";
import type { GenericId as Id } from "convex/values";
import { anyApi, componentsGeneric } from "convex/server";

/**
 * A utility for referencing Convex functions in your app's public API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = api.myModule.myFunction;
 * ```
 */
export const api: {
  accessTokenSigningKey: {
    active: FunctionReference<
      "query",
      "public",
      {},
      null | {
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
      }
    >;
    ensure: FunctionReference<
      "action",
      "public",
      {},
      {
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
      }
    >;
  };
  convexServer: {
    credential: FunctionReference<
      "action",
      "public",
      { organizationId: string },
      null | { credential: string }
    >;
    remove: FunctionReference<
      "mutation",
      "public",
      { organizationId: string },
      null
    >;
    save: FunctionReference<
      "action",
      "public",
      { credential: string; organizationId: string },
      null
    >;
  };
  npmConnection: {
    ensurePasskey: FunctionReference<
      "action",
      "public",
      { accountId: string; organizationId: string },
      { credentialId: string; publicKeySpki: string }
    >;
    markRegistered: FunctionReference<
      "mutation",
      "public",
      { organizationId: string },
      null
    >;
    passkeyCreator: FunctionReference<
      "query",
      "public",
      { organizationId: string },
      { createdByAccountId: null | string; exists: boolean }
    >;
    recordCreatorOfUnrecordedPasskeys: FunctionReference<
      "mutation",
      "public",
      { accountId: string },
      number
    >;
    save: FunctionReference<
      "action",
      "public",
      { organizationId: string; token: string },
      null
    >;
    sign: FunctionReference<
      "action",
      "public",
      { challenge: ArrayBuffer; organizationId: string },
      { credentialId: string; signature: ArrayBuffer }
    >;
    status: FunctionReference<
      "query",
      "public",
      { organizationId: string },
      { hasToken: boolean; passkeyRegistered: boolean }
    >;
    token: FunctionReference<
      "action",
      "public",
      { organizationId: string },
      null | { passkeyId?: string; token: string }
    >;
  };
  orgKeychain: {
    ensure: FunctionReference<
      "action",
      "public",
      { organizationId: string; rpId: string },
      { credentialId: string; passkeyId: string; publicKeySpki: string }
    >;
    lookup: FunctionReference<
      "query",
      "public",
      { organizationId: string; rpId: string },
      null | { credentialId: string; passkeyId: string; publicKeySpki: string }
    >;
    sign: FunctionReference<
      "action",
      "public",
      { challenge: ArrayBuffer; organizationId: string; passkeyId: string },
      { signature: ArrayBuffer }
    >;
  };
  ssh: {
    createKey: FunctionReference<
      "action",
      "public",
      { accountId: string },
      { publicKey: string }
    >;
    importExisting: FunctionReference<
      "mutation",
      "public",
      {
        accountId: string;
        createdAt: number;
        keyVersion: number;
        publicKey: string;
        sealedPrivateKey: string;
      },
      "copied" | "alreadyPresent"
    >;
    publicKey: FunctionReference<
      "query",
      "public",
      { accountId: string },
      null | { publicKey: string }
    >;
    sealed: FunctionReference<
      "query",
      "public",
      { accountId: string },
      null | { keyVersion: number; sealedPrivateKey: string }
    >;
    setKeyComments: FunctionReference<"mutation", "public", {}, number>;
    sign: FunctionReference<
      "action",
      "public",
      { accountId: string; data: ArrayBuffer },
      { signature: ArrayBuffer }
    >;
  };
  workerSigningKeys: {
    active: FunctionReference<
      "query",
      "public",
      { organizationId: string },
      any
    >;
  };
} = anyApi as any;

/**
 * A utility for referencing Convex functions in your app's internal API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = internal.myModule.myFunction;
 * ```
 */
export const internal: {
  accessTokenSigningKey: {
    store: FunctionReference<
      "mutation",
      "internal",
      {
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
      },
      {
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
      }
    >;
  };
  convexServer: {
    sealedCredential: FunctionReference<
      "query",
      "internal",
      { organizationId: string },
      null | { keyVersion: number; sealedCredential: string }
    >;
    store: FunctionReference<
      "mutation",
      "internal",
      { keyVersion: number; organizationId: string; sealedCredential: string },
      null
    >;
  };
  npmConnection: {
    passkeyPublic: FunctionReference<
      "query",
      "internal",
      { organizationId: string },
      null | { credentialId: string; publicKeySpki: string }
    >;
    sealedPasskey: FunctionReference<
      "query",
      "internal",
      { organizationId: string },
      null | {
        credentialId: string;
        keyVersion: number;
        sealedPrivateKey: string;
      }
    >;
    sealedToken: FunctionReference<
      "query",
      "internal",
      { organizationId: string },
      null | { keyVersion: number; sealedToken: string }
    >;
    store: FunctionReference<
      "mutation",
      "internal",
      { keyVersion: number; organizationId: string; sealedToken: string },
      null
    >;
    storePasskey: FunctionReference<
      "mutation",
      "internal",
      {
        createdByAccountId: string;
        credentialId: string;
        keyVersion: number;
        organizationId: string;
        publicKeySpki: string;
        sealedPrivateKey: string;
      },
      { credentialId: string; publicKeySpki: string }
    >;
  };
  orgKeychain: {
    adoptLegacy: FunctionReference<
      "mutation",
      "internal",
      { organizationId: string; passkeyId: string },
      null | { credentialId: string; passkeyId: string; publicKeySpki: string }
    >;
    publicFor: FunctionReference<
      "query",
      "internal",
      { organizationId: string; rpId: string },
      null | { credentialId: string; passkeyId: string; publicKeySpki: string }
    >;
    sealed: FunctionReference<
      "query",
      "internal",
      { organizationId: string; passkeyId: string },
      null | {
        credentialId: string;
        keyVersion: number;
        sealedPrivateKey: string;
      }
    >;
    store: FunctionReference<
      "mutation",
      "internal",
      {
        credentialId: string;
        keyVersion: number;
        organizationId: string;
        passkeyId: string;
        publicKeySpki: string;
        rpId: string;
        sealedPrivateKey: string;
      },
      { credentialId: string; passkeyId: string; publicKeySpki: string }
    >;
  };
  ssh: {
    publicKeyForAccount: FunctionReference<
      "query",
      "internal",
      { accountId: string },
      null | string
    >;
    sealedForAccount: FunctionReference<
      "query",
      "internal",
      { accountId: string },
      null | { keyVersion: number; sealedPrivateKey: string }
    >;
    storeKey: FunctionReference<
      "mutation",
      "internal",
      {
        accountId: string;
        keyVersion: number;
        publicKey: string;
        sealedPrivateKey: string;
      },
      string
    >;
  };
} = anyApi as any;

export const components = componentsGeneric() as unknown as {};
