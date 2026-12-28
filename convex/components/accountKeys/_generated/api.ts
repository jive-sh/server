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
    markRegistered: FunctionReference<
      "mutation",
      "public",
      { organizationId: string },
      null
    >;
    save: FunctionReference<
      "action",
      "public",
      { organizationId: string; token: string },
      null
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
      null | { token: string }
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
  };
} = anyApi as any;

export const components = componentsGeneric() as unknown as {};
