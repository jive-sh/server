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

/**
 * A utility for referencing Convex functions in your app's public API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = api.myModule.myFunction;
 * ```
 */
export declare const api: {
  accounts: {
    gitIdentity: FunctionReference<
      "query",
      "public",
      { sessionToken: string },
      { gitEmail: string | null; gitUsername: string | null }
    >;
    me: FunctionReference<
      "query",
      "public",
      { sessionToken: string },
      null | {
        createdAt: number;
        passkeys: Array<{ createdAt: number; credentialId: string }>;
        sessionExpiresAt: number;
        username: string;
      }
    >;
    preferences: FunctionReference<
      "query",
      "public",
      { sessionToken: string },
      {
        appearance?: "system" | "light" | "dark";
        tabStyle?: "flat" | "boxed";
        theme?: "ink" | "slate" | "paper" | "terminal" | "bloom" | "bold";
      }
    >;
    setGitIdentity: FunctionReference<
      "mutation",
      "public",
      {
        gitEmail?: string | null;
        gitUsername?: string | null;
        sessionToken: string;
      },
      { gitEmail: string | null; gitUsername: string | null }
    >;
    setPreferences: FunctionReference<
      "mutation",
      "public",
      {
        appearance?: "system" | "light" | "dark";
        sessionToken: string;
        tabStyle?: "flat" | "boxed";
        theme?: "ink" | "slate" | "paper" | "terminal" | "bloom" | "bold";
      },
      {
        appearance?: "system" | "light" | "dark";
        tabStyle?: "flat" | "boxed";
        theme?: "ink" | "slate" | "paper" | "terminal" | "bloom" | "bold";
      }
    >;
    setUsername: FunctionReference<
      "mutation",
      "public",
      { sessionToken: string; username: string },
      { username: string }
    >;
  };
  appCrashReports: {
    record: FunctionReference<
      "mutation",
      "public",
      {
        deviceSecret: string;
        report: {
          at: number;
          kind: "workflow-render" | "uncaught-js" | "expo-recovery";
          release?: string;
          runtime: string;
          stack: Array<string>;
          updateId?: string;
        };
        sessionToken: string;
      },
      boolean
    >;
  };
  approvalDevices: {
    disable: FunctionReference<
      "mutation",
      "public",
      { expoPushToken: string; sessionToken: string },
      null
    >;
    enable: FunctionReference<
      "mutation",
      "public",
      { expoPushToken: string; label: string; sessionToken: string },
      null
    >;
    list: FunctionReference<
      "query",
      "public",
      { sessionToken: string },
      null | Array<{ createdAt: number; label: string }>
    >;
  };
  auth: {
    addPasskey: FunctionReference<
      "action",
      "public",
      { challenge: string; name?: string; response: any; sessionToken: string },
      null
    >;
    addPasskeyOptions: FunctionReference<
      "action",
      "public",
      { sessionToken: string },
      { options: any }
    >;
    register: FunctionReference<
      "action",
      "public",
      {
        approvalLinkSecret?: string;
        challenge: string;
        response: any;
        signInRequestId?: string;
        trustedMachineName?: string;
      },
      {
        expiresAt: number;
        returnUrl?: string;
        sessionToken: string;
        username: string;
      }
    >;
    registrationOptions: FunctionReference<
      "action",
      "public",
      {},
      { options: any }
    >;
    signIn: FunctionReference<
      "action",
      "public",
      {
        approvalLinkSecret?: string;
        challenge: string;
        response: any;
        signInRequestId?: string;
        trustedMachineName?: string;
      },
      {
        expiresAt: number;
        returnUrl?: string;
        sessionToken: string;
        username: string;
      }
    >;
    signInOptions: FunctionReference<"action", "public", {}, { options: any }>;
  };
  billing: {
    accessToken: FunctionReference<
      "action",
      "public",
      { sessionToken: string },
      { expiresAt: number; server: string; token: string }
    >;
    mine: FunctionReference<
      "query",
      "public",
      { sessionToken: string },
      {
        managed:
          | { status: "allowed" }
          | { status: "comingSoon" }
          | { status: "needsBilling" }
          | { status: "paymentFailed" };
        required: boolean;
        server?: string;
        status?: "cardOnFile" | "paymentFailed" | "none";
      }
    >;
    organization: FunctionReference<
      "query",
      "public",
      { name: string; sessionToken: string },
      | { hosting: "none" }
      | { hosting: "selfHosted" }
      | {
          hosting: "managed";
          limitsSync:
            | { status: "synced"; syncedAt: number }
            | { status: "pending" }
            | { attemptedAt: number; reason: string; status: "failed" };
          tier: "free" | "pro" | "scale";
          tiers: Array<{
            description: string;
            id: "free" | "pro" | "scale";
            limits: Array<{
              disable: number;
              key:
                | "database-io"
                | "function-calls"
                | "data-egress"
                | "query-mutation-compute";
              label: string;
              unit: string;
              warning: number;
              window: "month";
            }>;
            name: string;
          }>;
          usage:
            | {
                complete: boolean;
                lines: Array<{
                  included?: number;
                  label: string;
                  measuredOn?: number;
                  projectedCost?: number;
                  projectedValue?: number;
                  unit: string;
                  value?: number;
                }>;
                metrics: Array<{
                  key:
                    | "database-io"
                    | "function-calls"
                    | "data-egress"
                    | "query-mutation-compute";
                  label: string;
                  limit: number;
                  unit: string;
                  used?: number;
                  warning: number;
                }>;
                monthEndsAt: number;
                prices: { plan: string; readOn: string; url: string };
                projectedCost?: number;
                sampledAt: number;
                status: "measured";
              }
            | { status: "loading" }
            | { status: "unavailable" }
            | { status: "ownersOnly" };
        }
    >;
    payer: FunctionReference<
      "query",
      "public",
      { name: string; sessionToken: string },
      | { kind: "none" }
      | { kind: "jive" }
      | { kind: "account"; username: string; you: boolean }
    >;
  };
  computeWorkers: {
    allow: FunctionReference<
      "action",
      "public",
      {
        connection?: string;
        grants: Array<{
          immutableId?: string;
          instance: string;
          permission: string;
          resourceType: string;
        }>;
        holder: { repository: Id<"codeRepositories"> } | { account: "self" };
        organizationName: string;
        sessionToken: string;
      },
      | { holder: string; status: "allowed" }
      | { reason: string; status: "refused" }
    >;
    createVolume: FunctionReference<
      "action",
      "public",
      {
        connection?: string;
        organizationName: string;
        sessionToken: string;
        spec: { name: string; pool: string; region: string; sizeGib: number };
      },
      any
    >;
    get: FunctionReference<
      "action",
      "public",
      {
        connection?: string;
        id: string;
        organizationName: string;
        sessionToken: string;
      },
      any
    >;
    remove: FunctionReference<
      "action",
      "public",
      {
        connection?: string;
        id: string;
        organizationName: string;
        sessionToken: string;
      },
      any
    >;
    removeVolume: FunctionReference<
      "action",
      "public",
      {
        connection?: string;
        id: string;
        organizationName: string;
        sessionToken: string;
      },
      any
    >;
    run: FunctionReference<
      "action",
      "public",
      {
        connection?: string;
        organizationName: string;
        sessionToken: string;
        spec: {
          command: Array<string>;
          cpus: number;
          environment: Record<string, string>;
          filesystems: Array<{
            filesystem: string;
            path: string;
            readOnly?: boolean;
          }>;
          image: string;
          memoryGib: number;
          name: string;
          network:
            | { kind: "none" }
            | {
                addresses: Array<string>;
                kind: "addresses";
                ports?: Array<number>;
              }
            | { kind: "internet" };
          pool: string;
          timeoutSeconds: number;
        };
      },
      any
    >;
  };
  connections: {
    completeNpmConnection: FunctionReference<
      "action",
      "public",
      { requestId: string; token: string },
      null
    >;
    connect: FunctionReference<
      "action",
      "public",
      { blob: string; sessionToken: string; system: "github" },
      | { account: string; previousNotEnded?: string; status: "connected" }
      | { reason: string; status: "refused" }
    >;
    connectable: FunctionReference<
      "query",
      "public",
      { sessionToken: string; system: "github" },
      { organizations: Array<string> }
    >;
    connectJira: FunctionReference<
      "action",
      "public",
      { blob: string; organizationName: string; sessionToken: string },
      | { account: string; previousNotEnded?: string; status: "connected" }
      | { reason: string; status: "refused" }
    >;
    disconnect: FunctionReference<
      "action",
      "public",
      { organizationName: string; sessionToken: string; system: "github" },
      | { notEnded?: string; status: "disconnected" }
      | { status: "missing" }
      | { reason: string; status: "refused" }
    >;
    poll: FunctionReference<
      "action",
      "public",
      {
        organizationName: string;
        requestId: string;
        sessionToken: string;
        system: string;
      },
      | {
          requestId: string;
          status: "waiting";
          step:
            | {
                expiresAt: number;
                kind: "device-code";
                pollAfterMs: number;
                userCode: string;
                verificationUrl: string;
                verificationUrlComplete?: string;
              }
            | {
                authorizationUrl: string;
                expiresAt: number;
                kind: "oauth-pkce";
                pollAfterMs: number;
              };
        }
      | { status: "completed"; step: { connectionId: string; kind: "done" } }
      | { reason: string; status: "refused" }
    >;
    start: FunctionReference<
      "action",
      "public",
      {
        inputs: Record<string, string>;
        organizationName: string;
        sessionToken: string;
        system: string;
      },
      | {
          requestId: string;
          status: "waiting";
          step:
            | {
                expiresAt: number;
                kind: "device-code";
                pollAfterMs: number;
                userCode: string;
                verificationUrl: string;
                verificationUrlComplete?: string;
              }
            | {
                authorizationUrl: string;
                expiresAt: number;
                kind: "oauth-pkce";
                pollAfterMs: number;
              };
        }
      | { status: "completed"; step: { connectionId: string; kind: "done" } }
      | { reason: string; status: "refused" }
    >;
  };
  connectorCredentials: {
    issue: FunctionReference<
      "action",
      "public",
      { sessionToken: string; variables: Array<string> },
      {
        issued: Record<string, string>;
        refused: Array<{ reason: string; variable: string }>;
      }
    >;
  };
  feedback: {
    createComment: FunctionReference<
      "mutation",
      "public",
      {
        attemptId?: string;
        body: string;
        postId: Id<"feedbackPosts">;
        sessionToken: string;
      },
      Id<"feedbackComments">
    >;
    createPost: FunctionReference<
      "action",
      "public",
      {
        attemptId?: string;
        body: string;
        packageName?: string;
        section: "platform" | "workflows" | "connectors" | "abstractions";
        sessionToken: string;
        title: string;
      },
      Id<"feedbackPosts">
    >;
    deleteComment: FunctionReference<
      "mutation",
      "public",
      { commentId: Id<"feedbackComments">; sessionToken: string },
      null
    >;
    deletePost: FunctionReference<
      "mutation",
      "public",
      { postId: Id<"feedbackPosts">; sessionToken: string },
      null
    >;
    editComment: FunctionReference<
      "mutation",
      "public",
      { body: string; commentId: Id<"feedbackComments">; sessionToken: string },
      null
    >;
    editPost: FunctionReference<
      "action",
      "public",
      {
        body: string;
        packageName?: string | null;
        postId: Id<"feedbackPosts">;
        sessionToken: string;
        title: string;
      },
      null
    >;
    listComments: FunctionReference<
      "query",
      "public",
      {
        paginationOpts: {
          cursor: string | null;
          endCursor?: string | null;
          id?: number;
          maximumBytesRead?: number;
          maximumRowsRead?: number;
          numItems: number;
        };
        postId: Id<"feedbackPosts">;
        sessionToken: string;
      },
      {
        continueCursor: string;
        isDone: boolean;
        page: Array<{
          author: { username: string } | null;
          body: string;
          canEdit: boolean;
          canRemove: boolean;
          commentId: Id<"feedbackComments">;
          createdAt: number;
          editedAt: number | null;
          myVote: -1 | 0 | 1;
          postId: Id<"feedbackPosts">;
          score: number;
        }>;
        pageStatus?: "SplitRecommended" | "SplitRequired" | null;
        splitCursor?: string | null;
      }
    >;
    listPosts: FunctionReference<
      "query",
      "public",
      {
        paginationOpts: {
          cursor: string | null;
          endCursor?: string | null;
          id?: number;
          maximumBytesRead?: number;
          maximumRowsRead?: number;
          numItems: number;
        };
        section: "platform" | "workflows" | "connectors" | "abstractions";
        sessionToken: string;
      },
      {
        continueCursor: string;
        isDone: boolean;
        page: Array<{
          author: { username: string } | null;
          body: string;
          canEdit: boolean;
          canRemove: boolean;
          createdAt: number;
          editedAt: number | null;
          myVote: -1 | 0 | 1;
          packageName: string | null;
          postId: Id<"feedbackPosts">;
          score: number;
          section: "platform" | "workflows" | "connectors" | "abstractions";
          title: string;
        }>;
        pageStatus?: "SplitRecommended" | "SplitRequired" | null;
        splitCursor?: string | null;
      }
    >;
    voteComment: FunctionReference<
      "mutation",
      "public",
      {
        commentId: Id<"feedbackComments">;
        sessionToken: string;
        vote: -1 | 0 | 1;
      },
      { myVote: -1 | 0 | 1; score: number }
    >;
    votePost: FunctionReference<
      "mutation",
      "public",
      { postId: Id<"feedbackPosts">; sessionToken: string; vote: -1 | 0 | 1 },
      { myVote: -1 | 0 | 1; score: number }
    >;
  };
  keychain: {
    addPasskeyChallenge: FunctionReference<
      "action",
      "public",
      { sessionToken: string },
      { options: any }
    >;
    authorizeAddPasskey: FunctionReference<
      "action",
      "public",
      { challenge: string; response: any; sessionToken: string },
      { options: any }
    >;
    list: FunctionReference<
      "query",
      "public",
      { sessionToken: string },
      {
        passkeys: Array<{
          addedAt: number;
          lastUsedAt?: number;
          name?: string;
          passkeyId: string;
          usedByThisDevice: boolean;
        }>;
      }
    >;
    openPhoneLink: FunctionReference<
      "action",
      "public",
      { challenge: string; response: any; sessionToken: string },
      { claimSecret: string; expiresAt: number; requestId: string }
    >;
    phoneLinkChallenge: FunctionReference<
      "action",
      "public",
      { sessionToken: string },
      { options: any }
    >;
    removePasskey: FunctionReference<
      "action",
      "public",
      {
        challenge: string;
        passkeyId: string;
        response: any;
        sessionToken: string;
      },
      { sessionsEnded: number }
    >;
    removePasskeyChallenge: FunctionReference<
      "action",
      "public",
      { passkeyId: string; sessionToken: string },
      {
        endsSessions: Array<{
          deviceId: string;
          name?: string;
          thisDevice: boolean;
        }>;
        options: any;
      }
    >;
    renamePasskey: FunctionReference<
      "mutation",
      "public",
      { name: string; passkeyId: string; sessionToken: string },
      null
    >;
  };
  linkedDevices: {
    forget: FunctionReference<
      "mutation",
      "public",
      { deviceId: string; sessionToken: string },
      null
    >;
    history: FunctionReference<
      "query",
      "public",
      { deviceId: string; sessionToken: string },
      Array<{
        approvedBy?: { deviceId: string; name?: string };
        at: number;
        event: "signIn" | "request" | "phoneLink";
        ipAddress?: string;
        location?: {
          city?: string;
          countryCode?: string;
          latitude: number;
          longitude: number;
          region?: string;
        };
        outcome: "signedIn" | "pending" | "approved" | "refused" | "expired";
        programs?: Array<Array<string>>;
      }>
    >;
    list: FunctionReference<
      "query",
      "public",
      { sessionToken: string },
      {
        activeWithinMs: number;
        devices: Array<{
          activeNow: boolean;
          deviceId: string;
          ipAddress?: string;
          keyName?: string;
          kind: "computer" | "phone" | "browser" | "unknown";
          lastActiveAt?: number;
          location?: {
            city?: string;
            countryCode?: string;
            latitude: number;
            longitude: number;
            region?: string;
          };
          name?: string;
          osName?: string;
          passkeyProviderEnabled?: boolean;
          passkeyProviderUpdatedAt?: number;
          phoneLinkedAt?: number;
          sessionAdmin: boolean;
          sessionStartedAt?: number;
          signedIn: boolean;
          signedInAt?: number;
          thisDevice: boolean;
          trusted?: boolean;
        }>;
      }
    >;
    rename: FunctionReference<
      "mutation",
      "public",
      { deviceId: string; name: string; sessionToken: string },
      null
    >;
    sessionAdminChallenge: FunctionReference<
      "action",
      "public",
      { sessionToken: string },
      { options: any }
    >;
    signOut: FunctionReference<
      "mutation",
      "public",
      { deviceId: string; sessionToken: string },
      { sessionsEnded: number }
    >;
    trust: FunctionReference<
      "mutation",
      "public",
      { deviceId: string; nickname: string; sessionToken: string },
      null
    >;
    turnOffRemoteApproval: FunctionReference<
      "mutation",
      "public",
      { deviceId: string; sessionToken: string },
      null
    >;
    turnOffSessionAdmin: FunctionReference<
      "mutation",
      "public",
      { deviceId: string; sessionToken: string },
      null
    >;
    turnOnRemoteApproval: FunctionReference<
      "mutation",
      "public",
      { expoPushToken: string; sessionToken: string },
      null
    >;
    turnOnSessionAdmin: FunctionReference<
      "action",
      "public",
      {
        challenge: string;
        expoPushToken?: string;
        response: any;
        sessionToken: string;
      },
      null
    >;
    untrust: FunctionReference<
      "mutation",
      "public",
      { deviceId: string; sessionToken: string },
      null
    >;
  };
  machines: {
    list: FunctionReference<
      "query",
      "public",
      { sessionToken: string },
      Array<{
        firstSignedInAt: number;
        keyName: string;
        keyStorage: string;
        lastSignedInAt: number;
        location?: {
          city?: string;
          countryCode?: string;
          latitude: number;
          longitude: number;
          region?: string;
        };
        machineId: string;
        name: string;
        osName?: string;
        trusted: boolean;
      }>
    >;
    rename: FunctionReference<
      "mutation",
      "public",
      { machineId: string; nickname: string; sessionToken: string },
      null
    >;
    trust: FunctionReference<
      "mutation",
      "public",
      { machineId: string; nickname: string; sessionToken: string },
      null
    >;
    untrust: FunctionReference<
      "mutation",
      "public",
      { machineId: string; sessionToken: string },
      null
    >;
  };
  npmSessions: {
    markPasskeyRegistered: FunctionReference<
      "action",
      "public",
      { repositoryName: string; repositoryOwner: string; sessionToken: string },
      null
    >;
    status: FunctionReference<
      "query",
      "public",
      { repositoryName: string; repositoryOwner: string; sessionToken: string },
      { hasToken: boolean; passkeyRegistered: boolean }
    >;
  };
  organizationBuildPlan: {
    authenticatedConnections: FunctionReference<
      "query",
      "public",
      { name: string },
      null | {
        connections: Array<{
          connection: string;
          system: string;
          types: Array<{ provider: string; type: string }>;
        }>;
        url: string;
      }
    >;
    authenticatedUrl: FunctionReference<
      "query",
      "public",
      { name: string },
      null | string
    >;
  };
  organizationHandoff: {
    claimConvexSelfConnection: FunctionReference<
      "action",
      "public",
      { organizationName: string; sessionToken: string },
      | {
          blob: string;
          method: "deployment-key";
          mount: "backendHostConvex";
          reach: Array<string>;
          requested: Array<{ provider: string; resourceType: string }>;
          status: "claimed";
        }
      | { reason: string; status: "unavailable" }
      | { reason: string; status: "refused" }
    >;
    claimPendingConnection: FunctionReference<
      "action",
      "public",
      { organization: string; sessionToken: string },
      | {
          connection: {
            account: { id: string; name: string };
            credential: string;
            expiresAt: number | null;
            mount: string;
            organization: string;
            packageName: string;
            reach: Array<string>;
            refreshable: boolean;
            resources: Array<{ provider: string; resourceType: string }>;
            system: string;
          };
          status: "claimed";
        }
      | { reason: string; status: "refused" }
    >;
    claimSessionSyncSetup: FunctionReference<
      "action",
      "public",
      { organization: string; sessionToken: string },
      | {
          creatorAccountId?: Id<"accounts">;
          organization: string;
          status: "claimed";
          syncSecret: string;
        }
      | { reason: string; status: "refused" }
    >;
    markDeployed: FunctionReference<
      "action",
      "public",
      { organization: string; sessionToken: string },
      | {
          awaitingFirstDeploy: false;
          firstDeployedAt: number;
          organization: string;
          status: "recorded";
        }
      | { reason: string; status: "refused" }
    >;
  };
  organizationMemberships: {
    add: FunctionReference<
      "mutation",
      "public",
      {
        name: string;
        role: "owner" | "member";
        sessionToken: string;
        username: string;
      },
      { accountId: Id<"accounts">; username: string }
    >;
    list: FunctionReference<
      "query",
      "public",
      { name: string; sessionToken: string },
      {
        role: "owner" | "member";
        users: Array<{
          accountId: Id<"accounts">;
          role: "owner" | "member";
          username: string;
          you: boolean;
        }>;
      }
    >;
    remove: FunctionReference<
      "mutation",
      "public",
      { name: string; sessionToken: string; username: string },
      null
    >;
    setRole: FunctionReference<
      "mutation",
      "public",
      {
        name: string;
        role: "owner" | "member";
        sessionToken: string;
        username: string;
      },
      null
    >;
  };
  organizations: {
    billing: FunctionReference<
      "action",
      "public",
      { name: string; sessionToken: string },
      | { hosting: "none" }
      | { hosting: "selfHosted" }
      | {
          hosting: "managed";
          usage:
            | {
                complete: boolean;
                lines: Array<{
                  included?: number;
                  label: string;
                  measuredOn?: number;
                  projectedCost?: number;
                  projectedValue?: number;
                  unit: string;
                  value?: number;
                }>;
                monthEndsAt: number;
                prices: { plan: string; readOn: string; url: string };
                projectedCost?: number;
                status: "measured";
              }
            | { status: "unavailable" }
            | { status: "ownersOnly" };
        }
    >;
    billingSnapshot: FunctionReference<
      "query",
      "public",
      { name: string; sessionToken: string },
      | null
      | { hosting: "none" }
      | { hosting: "selfHosted" }
      | {
          hosting: "managed";
          usage:
            | {
                complete: boolean;
                lines: Array<{
                  included?: number;
                  label: string;
                  measuredOn?: number;
                  projectedCost?: number;
                  projectedValue?: number;
                  unit: string;
                  value?: number;
                }>;
                monthEndsAt: number;
                prices: { plan: string; readOn: string; url: string };
                projectedCost?: number;
                status: "measured";
              }
            | { status: "unavailable" }
            | { status: "ownersOnly" };
        }
    >;
    bindRepository: FunctionReference<
      "mutation",
      "public",
      {
        organization: string;
        repository: {
          immutableId: string;
          name: string;
          owner: string;
          ownerImmutableId: string;
        };
        sessionToken: string;
      },
      {
        organization: string;
        repository: {
          immutableId: string;
          name: string;
          owner: string;
          ownerImmutableId: string;
        };
      }
    >;
    byUuid: FunctionReference<
      "query",
      "public",
      { uuid: string },
      null | { domain: string; name: string; uuid: string }
    >;
    connectorGroups: FunctionReference<
      "query",
      "public",
      { name: string; sessionToken: string },
      {
        canConnect: boolean;
        categories: Array<{
          connectors: Array<{
            connect: {
              inputs: Array<{
                input:
                  | { _tag: "FreeText" }
                  | { _tag: "Choice"; options: Array<string> };
                name: string;
              }>;
              steps: Array<{ kind: "device-code" | "oauth-pkce" | "done" }>;
            } | null;
            connectHosts: Array<"app" | "extension">;
            connections: Array<{
              accountName: string | null;
              connectionId: string;
              resources: Array<{
                id: string;
                name: string;
                type: string;
                url?: string;
              }>;
            }>;
            name: string;
            resourceTypes: Array<string>;
            system: string;
          }>;
          kind: string;
          name: string;
        }>;
      }
    >;
    connectors: FunctionReference<
      "query",
      "public",
      { name: string; sessionToken: string },
      Array<
        | {
            account?: string;
            kind: "github";
            resources: { repositories: Array<{ name: string; owner: string }> };
            state: "connected" | "notConnected";
          }
        | {
            kind: "npm";
            resources: {
              packages: Array<{
                codeRepository: { name: string; owner: string };
                lastProvisionedAt: number;
                name: string;
              }>;
            };
            state: "connected" | "notConnected";
          }
        | {
            kind: "convex";
            resources: {
              server?:
                | { hosting: "managed"; url: string }
                | { hosting: "selfHosted"; url: string };
            };
            state: "connected" | "notConnected";
          }
      >
    >;
    convexServerUrl: FunctionReference<
      "query",
      "public",
      { name: string; sessionToken?: string },
      null | string
    >;
    create: FunctionReference<
      "action",
      "public",
      {
        convexServer:
          | { hosting: "managed" }
          | { adminKey: string; hosting: "selfHosted"; url: string };
        name: string;
        pendingConnectionId?: Id<"pendingGitHostConnections">;
        repository: {
          immutableId: string;
          name: string;
          owner: string;
          ownerImmutableId: string;
        };
        sessionToken: string;
      },
      {
        awaitingFirstDeploy: boolean;
        convexServer:
          | { hosting: "managed"; url: string }
          | { hosting: "selfHosted"; url: string };
        domain?: string;
        name: string;
        repository: { name: string; owner: string };
        starterCommitSha?: string;
        uuid?: string;
      }
    >;
    list: FunctionReference<
      "query",
      "public",
      { sessionToken: string },
      Array<{
        awaitingFirstDeploy: boolean;
        codeRepositories: Array<{ name: string; owner: string }>;
        convexServer?:
          | { hosting: "managed"; url: string }
          | { hosting: "selfHosted"; url: string };
        deployingRepository?: { name: string; owner: string };
        domain?: string;
        name: string;
        uuid?: string;
      }>
    >;
    remove: FunctionReference<
      "mutation",
      "public",
      { name: string; sessionToken: string },
      null
    >;
    requiredResources: FunctionReference<
      "query",
      "public",
      { name: string; sessionToken: string },
      Array<{
        chosen: boolean;
        label: string;
        name: string;
        provider: string;
        type: string;
      }>
    >;
    usage: FunctionReference<
      "action",
      "public",
      { sessionToken: string },
      Array<{
        name: string;
        usage:
          | {
              metrics: Array<{
                currentMonth: number;
                metric: string;
                unit: string;
              }>;
              seedStatus: string;
              status: "measured";
            }
          | { reason: string; status: "unavailable" };
      }>
    >;
    workflowCatalog: FunctionReference<
      "query",
      "public",
      { name: string; sessionToken: string },
      {
        canManage: boolean;
        packages: Array<{
          name: string;
          npmUrl: string;
          status: "pending" | "unavailable" | "ready";
          version: string | null;
          workflows: Array<{
            name: string;
            resources: Array<{
              binding: null | {
                connectionId: string;
                resourceId: string;
                resourceName: string;
              };
              connectorPresent: boolean;
              name: string;
              provider: string;
              type: string;
            }>;
          }>;
        }>;
      }
    >;
  };
  packageIndex: {
    list: FunctionReference<
      "query",
      "public",
      { kind?: "abstraction" | "connector" | "resource-provider" | "workflow" },
      Array<{
        firstSeenAt: number;
        kind: "abstraction" | "connector" | "resource-provider" | "workflow";
        name: string;
        npmUrl: string;
      }>
    >;
  };
  packages: {
    provision: FunctionReference<
      "action",
      "public",
      { packageName: string; registry: "npm"; sessionToken: string },
      | { status: "ready" }
      | { status: "inProgress" }
      | { reason: string; status: "refused" }
    >;
  };
  pendingGitHostConnections: {
    cancel: FunctionReference<
      "mutation",
      "public",
      {
        pendingConnectionId: Id<"pendingGitHostConnections">;
        sessionToken: string;
      },
      null
    >;
    list: FunctionReference<
      "query",
      "public",
      { sessionToken: string },
      Array<{
        account: { id: string; name: string };
        attachedOrganizationId?: Id<"organizations">;
        expiresAt: number;
        id: Id<"pendingGitHostConnections">;
        mount: string;
        packageName: string;
        system: string;
      }>
    >;
    listRepositories: FunctionReference<
      "action",
      "public",
      {
        owner?: string;
        pendingConnectionId: Id<"pendingGitHostConnections">;
        sessionToken: string;
      },
      | {
          account: { id: string; name: string };
          repositories: Array<{
            canPush: boolean;
            defaultBranch: string;
            fullName: string;
            immutableId: string;
            name: string;
            owner: string;
            ownerImmutableId: string;
            ownerType: "user" | "organization";
            url: string;
            visibility: "public" | "private";
          }>;
          status: "ok";
        }
      | { reason: string; status: "refused" }
    >;
    options: FunctionReference<
      "query",
      "public",
      { sessionToken: string },
      Array<{
        connect: {
          inputs: Array<{
            input:
              { _tag: "FreeText" } | { _tag: "Choice"; options: Array<string> };
            name: string;
          }>;
          steps: Array<{ kind: "device-code" | "oauth-pkce" | "done" }>;
        };
        mount: string;
        name: string;
        packageName: string;
        resourcePermissions: Array<{
          description: string;
          label: string;
          provider: string;
          resourceType: string;
        }>;
        system: string;
      }>
    >;
    pollSignIn: FunctionReference<
      "action",
      "public",
      { requestId: string; sessionToken: string; system: string },
      | {
          requestId: string;
          status: "waiting";
          step:
            | {
                expiresAt: number;
                kind: "device-code";
                pollAfterMs: number;
                userCode: string;
                verificationUrl: string;
                verificationUrlComplete?: string;
              }
            | {
                authorizationUrl: string;
                expiresAt: number;
                kind: "oauth-pkce";
                pollAfterMs: number;
              };
        }
      | { status: "completed"; step: { connectionId: string; kind: "done" } }
      | { reason: string; status: "refused" }
    >;
    startSignIn: FunctionReference<
      "action",
      "public",
      { inputs?: Record<string, string>; sessionToken: string; system: string },
      | {
          requestId: string;
          status: "waiting";
          step:
            | {
                expiresAt: number;
                kind: "device-code";
                pollAfterMs: number;
                userCode: string;
                verificationUrl: string;
                verificationUrlComplete?: string;
              }
            | {
                authorizationUrl: string;
                expiresAt: number;
                kind: "oauth-pkce";
                pollAfterMs: number;
              };
        }
      | { status: "completed"; step: { connectionId: string; kind: "done" } }
      | { reason: string; status: "refused" }
    >;
  };
  pipelineSessions: {
    signIn: FunctionReference<
      "action",
      "public",
      {},
      | { expiresAt: number; sessionToken: string; status: "signedIn" }
      | { reason: string; status: "refused" }
    >;
  };
  provision: {
    default: FunctionReference<
      "action",
      "public",
      {
        instance: any;
        kind: string;
        pipeline?: {
          environment?: string;
          repository: { name: string; owner: string };
        };
        sessionToken: string;
      },
      | {
          instance: any;
          instanceId: string;
          outputs?: Record<string, string>;
          status: "ready";
        }
      | { retryAfterSeconds: number; status: "inProgress" }
      | { reason: string; status: "personNeeded"; url: string }
      | {
          passkeyId?: string;
          reason: string;
          rpId: string;
          status: "passkeyApproval";
          url: string;
        }
      | { reason: string; status: "refused" }
    >;
  };
  sessions: {
    passkeyProviders: FunctionReference<
      "query",
      "public",
      { sessionToken: string },
      Array<{
        deviceId?: string;
        kind?: "computer" | "phone" | "browser" | "unknown";
        name?: string;
        osName?: string;
        passkeyProviderEnabled: true;
        passkeyProviderUpdatedAt?: number;
        sessionId: string;
        thisDevice: boolean;
        thisSession: boolean;
      }>
    >;
    renew: FunctionReference<
      "mutation",
      "public",
      { sessionToken: string },
      null | { sessionExpiresAt: number; username: string }
    >;
    reportPasskeyProvider: FunctionReference<
      "mutation",
      "public",
      { enabled: boolean; sessionToken: string },
      { passkeyProviderEnabled: boolean; passkeyProviderUpdatedAt: number }
    >;
    signOut: FunctionReference<
      "mutation",
      "public",
      { sessionToken: string },
      null
    >;
  };
  signInRequests: {
    addCaller: FunctionReference<
      "action",
      "public",
      {
        caller: { executableNames?: Array<string>; programs: Array<string> };
        claimSecret: string;
        requestId: string;
      },
      "added" | "gone"
    >;
    approve: FunctionReference<
      "action",
      "public",
      {
        challenge: string;
        requestId: string;
        response: any;
        sessionToken: string;
        trustedMachineName?: string;
      },
      null
    >;
    approveOptions: FunctionReference<
      "action",
      "public",
      { requestId: string; sessionToken: string },
      { options: any }
    >;
    claim: FunctionReference<
      "action",
      "public",
      { claimSecret: string; requestId: string; signature?: string },
      | { status: "pending" }
      | { expiresAt: number; sessionToken: string; status: "approved" }
      | { status: "gone" }
    >;
    claimForService: FunctionReference<
      "action",
      "public",
      { claimSecret: string; requestId: string },
      | { status: "pending" }
      | { expiresAt: number; status: "approved"; token: string }
      | { status: "gone" }
    >;
    describe: FunctionReference<
      "query",
      "public",
      { requestId: string },
      null | {
        callers: Array<{ programs: Array<string> }>;
        ipAddress?: string;
        jiveVersion?: string;
        location?: {
          city?: string;
          countryCode?: string;
          latitude: number;
          longitude: number;
          region?: string;
        };
        machine?: {
          keyName?: string;
          keyStorage: string;
          name: string;
          osName: string;
          trusted: boolean;
        };
        requestedAt: number;
        service?: { name: string; origin: string; returnUrl: string };
        status: "pending" | "approved";
        unidentifiedMachine?: { previousSignInAt?: number };
      }
    >;
    describeExpired: FunctionReference<
      "query",
      "public",
      { requestId: string; sessionToken: string },
      null | {
        callers: Array<{ programs: Array<string> }>;
        ipAddress?: string;
        jiveVersion?: string;
        location?: {
          city?: string;
          countryCode?: string;
          latitude: number;
          longitude: number;
          region?: string;
        };
        machine?: { keyName?: string; name: string; trusted: boolean };
        requestedAt: number;
        unidentifiedMachine?: {};
      }
    >;
    open: FunctionReference<
      "action",
      "public",
      { previousSessionToken?: string },
      {
        approvalDevices: number;
        claimSecret: string;
        expiresAt: number;
        loginUrl: string;
        requestId: string;
      }
    >;
    openForService: FunctionReference<
      "action",
      "public",
      { origin: string; returnUrl: string },
      {
        claimSecret: string;
        expiresAt: number;
        loginUrl: string;
        requestId: string;
      }
    >;
    refuse: FunctionReference<
      "mutation",
      "public",
      { requestId: string; sessionToken: string },
      null
    >;
  };
  workflows: {
    list: FunctionReference<
      "query",
      "public",
      { sessionToken?: string },
      Array<{ name: string; npmUrl: string }>
    >;
  };
};

/**
 * A utility for referencing Convex functions in your app's internal API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = internal.myModule.myFunction;
 * ```
 */
export declare const internal: {
  afterDeploy: {
    continueUuidBackfill: FunctionReference<"action", "internal", {}, null>;
    run: FunctionReference<
      "action",
      "internal",
      { environment: string; sourceCommitSha: string },
      {
        backfilledOrgUuids: number;
        checkedProvisioningRows: number;
        dnsReconcileScheduled: boolean;
        invalidProvisioningRows: number;
        usageLimitsFailed: number;
        usageLimitsSynced: number;
      }
    >;
  };
  appCrashReports: {
    forPhoneCheckIns: FunctionReference<
      "query",
      "internal",
      { username: string },
      Array<{
        lastCheckInAt: number;
        reports: Array<{
          at: number;
          kind: "workflow-render" | "uncaught-js" | "expo-recovery";
          release?: string;
          runtime: string;
          stack: Array<string>;
          updateId?: string;
        }>;
        running?: {
          app?: {
            channel?: string;
            runtime: string;
            update?: { id: string; publishedAt: number };
            updateCheck?: string;
          };
          release: string;
        };
      }>
    >;
  };
  approvalDevices: {
    forgetUnregistered: FunctionReference<
      "mutation",
      "internal",
      { expoPushTokens: Array<string> },
      null
    >;
    pushSignInRequest: FunctionReference<
      "action",
      "internal",
      {
        accountId: Id<"accounts">;
        expiresAt: number;
        requestId: Id<"signInRequests">;
      },
      null
    >;
    pushTargets: FunctionReference<
      "query",
      "internal",
      { accountId: Id<"accounts">; requestId: Id<"signInRequests"> },
      { body: string; expoPushTokens: Array<string>; title: string }
    >;
  };
  auth: {
    accountOfSession: FunctionReference<
      "mutation",
      "internal",
      { sessionToken: string },
      null | {
        accountId: Id<"accounts">;
        credentialIds: Array<string>;
        sessionId: Id<"sessions">;
        username: string;
        webAuthnUserId: string;
      }
    >;
    attachPasskey: FunctionReference<
      "mutation",
      "internal",
      {
        authorizedBy: Id<"passkeys">;
        credentialId: string;
        name?: string;
        phoneLink: boolean;
        publicKey: string;
        sessionToken: string;
      },
      null
    >;
    createAccount: FunctionReference<
      "mutation",
      "internal",
      {
        approvalLinkSecret?: string;
        credentialId: string;
        orgMasterKeyVersion?: number;
        publicKey: string;
        sealedOrgMaster?: string;
        signInRequestId?: string;
        tokenHash: string;
        trustedMachineName?: string;
        username: string;
        webAuthnUserId: string;
      },
      { accountId: Id<"accounts">; expiresAt: number; returnUrl?: string }
    >;
    deleteChallenge: FunctionReference<
      "mutation",
      "internal",
      { id: Id<"webAuthnChallenges"> },
      null
    >;
    openSession: FunctionReference<
      "mutation",
      "internal",
      {
        accountId: Id<"accounts">;
        approvalLinkSecret?: string;
        orgMasterKeyVersion?: number;
        passkeyId: Id<"passkeys">;
        sealedOrgMaster?: string;
        signInRequestId?: string;
        tokenHash: string;
        trustedMachineName?: string;
      },
      { expiresAt: number; returnUrl?: string; username: string }
    >;
    passkeyByCredentialId: FunctionReference<
      "query",
      "internal",
      { credentialId: string },
      null | {
        accountId: Id<"accounts">;
        credentialId: string;
        passkeyId: Id<"passkeys">;
        publicKey: string;
      }
    >;
    spendChallenge: FunctionReference<
      "mutation",
      "internal",
      {
        challengeHash: string;
        purpose:
          | "registration"
          | "signIn"
          | "addPasskey"
          | "authorizeAddPasskey"
          | "linkPhone"
          | "removePasskey"
          | "enableSessionAdmin"
          | "approveAsSessionAdmin";
      },
      null | {
        accountId?: Id<"accounts">;
        authorizedBy?: Id<"passkeys">;
        deviceId?: Id<"linkedDevices">;
        phoneLink?: true;
        registration?: { username: string; webAuthnUserId: string };
        removes?: Id<"passkeys">;
        requestId?: Id<"signInRequests">;
        sessionId?: Id<"sessions">;
      }
    >;
    storeChallenge: FunctionReference<
      "mutation",
      "internal",
      {
        accountId?: Id<"accounts">;
        authorizedBy?: Id<"passkeys">;
        challengeHash: string;
        deviceId?: Id<"linkedDevices">;
        phoneLink?: true;
        purpose:
          | "registration"
          | "signIn"
          | "addPasskey"
          | "authorizeAddPasskey"
          | "linkPhone"
          | "removePasskey"
          | "enableSessionAdmin"
          | "approveAsSessionAdmin";
        registration?: { username: string; webAuthnUserId: string };
        removes?: Id<"passkeys">;
        requestId?: Id<"signInRequests">;
        sessionId?: Id<"sessions">;
      },
      null
    >;
    usernameTaken: FunctionReference<
      "query",
      "internal",
      { username: string },
      boolean
    >;
  };
  billing: {
    accessTokenAuthority: FunctionReference<
      "query",
      "internal",
      { sessionToken: string },
      { account: Id<"accounts">; required: boolean; sessionExpiresAt: number }
    >;
    billingServer: FunctionReference<
      "query",
      "internal",
      {},
      null | { siteUrl: string; url: string }
    >;
    managedOrganizationsPage: FunctionReference<
      "query",
      "internal",
      { cursor: string | null; team: number },
      { cursor: string | null; organizationIds: Array<Id<"organizations">> }
    >;
    organizationLimitsTarget: FunctionReference<
      "query",
      "internal",
      { organizationId: Id<"organizations"> },
      null | {
        deploymentUrl: string;
        name: string;
        organizationId: Id<"organizations">;
        team: number;
        tier: "free" | "pro" | "scale";
      }
    >;
    receiveStatus: FunctionReference<
      "action",
      "internal",
      { token: string },
      "recorded" | "stale" | "refused"
    >;
    recordStatus: FunctionReference<
      "mutation",
      "internal",
      {
        account: string;
        changedAt: number;
        status: "cardOnFile" | "paymentFailed" | "none";
      },
      "recorded" | "stale" | "refused"
    >;
    recordUsageLimitsSync: FunctionReference<
      "mutation",
      "internal",
      {
        organizationId: Id<"organizations">;
        sync:
          | {
              deploymentUrl: string;
              status: "synced";
              syncedAt: number;
              tier: "free" | "pro" | "scale";
            }
          | {
              attemptedAt: number;
              deploymentUrl: string;
              reason: string;
              status: "failed";
              tier: "free" | "pro" | "scale";
            };
        tier: "free" | "pro" | "scale";
      },
      null
    >;
    setManagedOrganizationsNeedBilling: FunctionReference<
      "mutation",
      "internal",
      { required: boolean },
      null
    >;
    setOrganizationTier: FunctionReference<
      "mutation",
      "internal",
      { organizationName: string; tier: "free" | "pro" | "scale" },
      {
        organizationId: Id<"organizations">;
        syncScheduled: boolean;
        tier: "free" | "pro" | "scale";
      }
    >;
    syncAllOrganizationLimits: FunctionReference<
      "action",
      "internal",
      {},
      { failed: number; skipped: boolean; synced: number }
    >;
    syncOrganizationLimits: FunctionReference<
      "action",
      "internal",
      { organizationId: Id<"organizations"> },
      | {
          created: number;
          deleted: number;
          status: "synced";
          tier: "free" | "pro" | "scale";
          unchanged: number;
          updated: number;
        }
      | { reason: string; status: "skipped" }
      | { reason: string; status: "failed"; tier: "free" | "pro" | "scale" }
    >;
  };
  computeWorkers: {
    callerOf: FunctionReference<
      "query",
      "internal",
      { organizationName: string; sessionToken: string },
      any
    >;
    replaceGrants: FunctionReference<
      "mutation",
      "internal",
      {
        connection?: string;
        grants: Array<{
          immutableId?: string;
          instance: string;
          permission: string;
          resourceType: string;
        }>;
        holder: { repository: Id<"codeRepositories"> } | { account: "self" };
        organizationName: string;
        sessionToken: string;
      },
      | { holder: string; status: "allowed" }
      | { reason: string; status: "refused" }
    >;
  };
  connections: {
    mayConnect: FunctionReference<
      "mutation",
      "internal",
      { sessionToken: string },
      | {
          owner: Id<"accounts">;
          status: "allowed";
          uses: Array<{
            organization: Id<"organizations">;
            reach: Array<string>;
          }>;
        }
      | { reason: string; status: "refused" }
    >;
    openNpmConnectionRequest: FunctionReference<
      "action",
      "internal",
      { organizationName: string },
      { deploymentUrl: string; requestId: string }
    >;
    ownedOrganization: FunctionReference<
      "query",
      "internal",
      { organizationName: string; sessionToken: string },
      Id<"organizations"> | null
    >;
    redeemNpmConnectionRequest: FunctionReference<
      "mutation",
      "internal",
      { requestHash: string },
      null | Id<"organizations">
    >;
    storeNpmConnectionRequest: FunctionReference<
      "mutation",
      "internal",
      { organizationName: string; requestHash: string },
      null
    >;
  };
  connectorCredentials: {
    organizationName: FunctionReference<
      "query",
      "internal",
      { organizationId: Id<"organizations"> },
      string
    >;
  };
  connectorSignIns: {
    access: FunctionReference<
      "query",
      "internal",
      {
        organizationName: string;
        requiresManagedTarget?: boolean;
        sessionToken: string;
        sharedGitHub: boolean;
        system: string;
      },
      any
    >;
    claimOAuth: FunctionReference<
      "mutation",
      "internal",
      { stateHash: string },
      any
    >;
    finishOAuth: FunctionReference<
      "mutation",
      "internal",
      {
        id: Id<"connectorOAuthRequests">;
        outcome:
          | { connectionId: string; status: "completed" }
          | { reason: string; status: "refused" };
        requestId: string;
      },
      null
    >;
    readOAuth: FunctionReference<
      "query",
      "internal",
      {
        organization: Id<"organizations">;
        owner: Id<"accounts">;
        requestId: string;
        session: Id<"sessions">;
        system: string;
      },
      any
    >;
    receiveOAuth: FunctionReference<
      "action",
      "internal",
      { code?: string; state: string },
      boolean
    >;
    storeOAuth: FunctionReference<
      "mutation",
      "internal",
      {
        authorization: { keyVersion: number; sealed: string };
        expiresAt: number;
        inputs: Record<string, string>;
        managedTarget?: { name: string; url: string };
        organization: Id<"organizations">;
        owner: Id<"accounts">;
        redirectUri: string;
        requestId: string;
        session: Id<"sessions">;
        stateHash: string;
        system: string;
        verifier: { keyVersion: number; sealed: string };
      },
      any
    >;
  };
  deploys: {
    afterDeploy: FunctionReference<
      "action",
      "internal",
      { environment: string; sourceCommitSha: string },
      {
        convexServers: number;
        devices: {
          approvalDevices: number;
          machines: number;
          sessions: number;
        };
        memberships: {
          organizations: number;
          registeredWithOwner: number;
          withoutOwner: number;
        };
        npmConnections: number;
        ownersRecorded: number;
        phoneCheckIns: {
          lastAt?: number;
          phones: number;
          running: Array<{
            lastAt: number;
            phones: number;
            running: {
              app?: {
                channel?: string;
                runtime: string;
                update?: { id: string; publishedAt: number };
                updateCheck?: string;
              };
              release: string;
            };
          }>;
        };
        repositories: number;
      }
    >;
  };
  feedback: {
    insertPost: FunctionReference<
      "mutation",
      "internal",
      {
        attemptId?: string;
        body: string;
        packageName?: string;
        section: "platform" | "workflows" | "connectors" | "abstractions";
        sessionToken: string;
        title: string;
      },
      Id<"feedbackPosts">
    >;
    postWriteSubject: FunctionReference<
      "query",
      "internal",
      { postId?: Id<"feedbackPosts">; sessionToken: string },
      "platform" | "workflows" | "connectors" | "abstractions" | null
    >;
    pruneActivity: FunctionReference<"mutation", "internal", {}, null>;
    updatePost: FunctionReference<
      "mutation",
      "internal",
      {
        body: string;
        packageName?: string | null;
        postId: Id<"feedbackPosts">;
        sessionToken: string;
        title: string;
      },
      null
    >;
  };
  keychain: {
    detachPasskey: FunctionReference<
      "mutation",
      "internal",
      { authorizedBy: Id<"passkeys">; passkeyId: string; sessionToken: string },
      { sessionsEnded: number }
    >;
    passkeyOfAccount: FunctionReference<
      "query",
      "internal",
      { accountId: Id<"accounts">; credentialId: string },
      null | {
        credentialId: string;
        passkeyId: Id<"passkeys">;
        publicKey: string;
      }
    >;
    phoneLinkAuthorization: FunctionReference<
      "query",
      "internal",
      { sessionToken: string },
      null | { authorizedBy: Id<"passkeys"> }
    >;
    removalOf: FunctionReference<
      "query",
      "internal",
      { passkeyId: string; sessionToken: string },
      {
        credentialId: string;
        endsSessions: Array<{
          deviceId: string;
          name?: string;
          thisDevice: boolean;
        }>;
        passkeyId: Id<"passkeys">;
      }
    >;
    storePhoneLink: FunctionReference<
      "mutation",
      "internal",
      {
        claimSecretHash: string;
        passkeyId: Id<"passkeys">;
        sessionToken: string;
      },
      { expiresAt: number; requestId: string }
    >;
  };
  linkedDevices: {
    backfill: FunctionReference<
      "mutation",
      "internal",
      {},
      { approvalDevices: number; machines: number; sessions: number }
    >;
    checkIn: FunctionReference<
      "mutation",
      "internal",
      {
        device:
          | {
              keyStorage: string;
              kind: "computer";
              osName: string;
              publicKey: string;
            }
          | {
              expoPushToken?: string;
              kind: "phone" | "browser";
              osName: string;
              running?: {
                app?: {
                  channel?: string;
                  runtime: string;
                  update?: { id: string; publishedAt: number };
                  updateCheck?: string;
                };
                release: string;
              };
              secretHash: string;
            };
        ipAddress?: string;
        location?: {
          city?: string;
          countryCode?: string;
          latitude: number;
          longitude: number;
          region?: string;
        };
        sessionToken: string;
      },
      { status: "recorded" } | { reason: string; status: "refused" }
    >;
    checkInWithKey: FunctionReference<
      "action",
      "internal",
      {
        ipAddress?: string;
        machine: { keyStorage: string; osName: string; publicKey: string };
        sessionToken: string;
        signature: string;
        signedAt: number;
      },
      { status: "recorded" } | { reason: string; status: "refused" }
    >;
    checkInWithSecret: FunctionReference<
      "action",
      "internal",
      {
        deviceSecret: string;
        expoPushToken?: string;
        ipAddress?: string;
        kind: "phone" | "browser";
        osName: string;
        running?: {
          app?: {
            channel?: string;
            runtime: string;
            update?: { id: string; publishedAt: number };
            updateCheck?: string;
          };
          release: string;
        };
        sessionToken: string;
      },
      { status: "recorded" } | { reason: string; status: "refused" }
    >;
    grantSessionAdmin: FunctionReference<
      "mutation",
      "internal",
      {
        deviceId: Id<"linkedDevices">;
        expoPushToken?: string;
        passkeyId: Id<"passkeys">;
        sessionToken: string;
      },
      null
    >;
    lastSeenBySession: FunctionReference<
      "query",
      "internal",
      { sessionToken: string },
      null | {
        ipAddress?: string;
        location?: {
          city?: string;
          countryCode?: string;
          latitude: number;
          longitude: number;
          region?: string;
        };
      }
    >;
    migrateSessionAdmins: FunctionReference<"mutation", "internal", {}, null>;
    migrateSessionAdminsOnDeploy: FunctionReference<
      "action",
      "internal",
      { environment: string; sourceCommitSha: string },
      null
    >;
    phoneCheckIns: FunctionReference<
      "action",
      "internal",
      {},
      {
        lastAt?: number;
        phones: number;
        running: Array<{
          lastAt: number;
          phones: number;
          running: {
            app?: {
              channel?: string;
              runtime: string;
              update?: { id: string; publishedAt: number };
              updateCheck?: string;
            };
            release: string;
          };
        }>;
      }
    >;
    phoneCheckInsPage: FunctionReference<
      "query",
      "internal",
      { cursor: string | null },
      {
        cursor: string | null;
        phones: Array<{
          lastAt: number;
          running?: {
            app?: {
              channel?: string;
              runtime: string;
              update?: { id: string; publishedAt: number };
              updateCheck?: string;
            };
            release: string;
          };
        }>;
      }
    >;
    prune: FunctionReference<
      "mutation",
      "internal",
      { page?: { before: number; cursor: null | string } },
      null
    >;
    sessionAdminSubject: FunctionReference<
      "query",
      "internal",
      { sessionToken: string },
      Id<"linkedDevices">
    >;
  };
  npmSessions: {
    callerForRepository: FunctionReference<
      "query",
      "internal",
      { repositoryName: string; repositoryOwner: string; sessionToken: string },
      null | { accountId: string; organizationId: string }
    >;
    markForRepository: FunctionReference<
      "mutation",
      "internal",
      { repositoryName: string; repositoryOwner: string; sessionToken: string },
      null
    >;
  };
  organizationCreations: {
    claim: FunctionReference<
      "mutation",
      "internal",
      {
        id: Id<"organizationCreations">;
        sessionToken: string;
        step: "project" | "deployment";
      },
      boolean
    >;
    managed: FunctionReference<
      "action",
      "internal",
      {
        name: string;
        pendingConnectionId?: Id<"pendingGitHostConnections">;
        repository: {
          immutableId: string;
          name: string;
          owner: string;
          ownerImmutableId: string;
        };
        sessionToken: string;
      },
      | { hosting: "managed"; url: string }
      | { hosting: "selfHosted"; url: string }
    >;
    recordProject: FunctionReference<
      "mutation",
      "internal",
      {
        id: Id<"organizationCreations">;
        project: { id: number; slug: string; team: number };
      },
      null
    >;
    reserve: FunctionReference<
      "mutation",
      "internal",
      {
        name: string;
        pendingConnectionId?: Id<"pendingGitHostConnections">;
        repository: {
          immutableId: string;
          name: string;
          owner: string;
          ownerImmutableId: string;
        };
        sessionToken: string;
      },
      | {
          server:
            | { hosting: "managed"; url: string }
            | { hosting: "selfHosted"; url: string };
          status: "ready";
        }
      | {
          accountId: Id<"accounts">;
          id: Id<"organizationCreations">;
          project?: { id: number; slug: string; team: number };
          projectRequested: boolean;
          status: "pending";
        }
    >;
  };
  organizationHandoff: {
    claimRow: FunctionReference<
      "mutation",
      "internal",
      {
        codeRepositoryId: Id<"codeRepositories">;
        organizationId: Id<"organizations">;
        organizationName: string;
      },
      | {
          row: {
            account: { id: string; name: string };
            accountId: Id<"accounts">;
            mount: string;
            packageName: string;
            reach: Array<string>;
            refreshable: boolean;
            resources: Array<{ provider: string; resourceType: string }>;
            sealed: { keyVersion: number; sealed: string };
            system: string;
            tokenExpiresAt: number | null;
          };
          status: "claimed";
        }
      | { reason: string; status: "refused" }
    >;
    convexSelfConnectionTarget: FunctionReference<
      "query",
      "internal",
      { organizationName: string; sessionToken: string },
      | {
          organizationId: Id<"organizations">;
          server:
            | {
                codeRepositoryId?: Id<"codeRepositories">;
                hosting: "managed";
                team: number;
                url: string;
              }
            | {
                codeRepositoryId?: Id<"codeRepositories">;
                hosting: "selfHosted";
                url: string;
              };
          status: "allowed";
        }
      | { reason: string; status: "unavailable" }
      | { reason: string; status: "refused" }
    >;
    recordDeployed: FunctionReference<
      "mutation",
      "internal",
      {
        codeRepositoryId: Id<"codeRepositories">;
        organizationId: Id<"organizations">;
        organizationName: string;
      },
      | {
          awaitingFirstDeploy: false;
          firstDeployedAt: number;
          organization: string;
          status: "recorded";
        }
      | { reason: string; status: "refused" }
    >;
    verifySessionSyncSetup: FunctionReference<
      "query",
      "internal",
      {
        codeRepositoryId: Id<"codeRepositories">;
        organizationId: Id<"organizations">;
        organizationName: string;
      },
      | {
          creatorAccountId?: Id<"accounts">;
          organizationId: Id<"organizations">;
          organizationName: string;
          status: "allowed";
        }
      | { reason: string; status: "refused" }
    >;
  };
  organizationMemberships: {
    set: FunctionReference<
      "mutation",
      "internal",
      {
        accountId: Id<"accounts">;
        organizationId: Id<"organizations">;
        role: "owner" | "member" | null;
      },
      null
    >;
  };
  organizations: {
    backfillMissingUuids: FunctionReference<
      "mutation",
      "internal",
      {},
      { hasMore: boolean; updated: number }
    >;
    bindConvexServer: FunctionReference<
      "mutation",
      "internal",
      {
        askedByAccountId?: Id<"accounts">;
        codeRepositoryId: Id<"codeRepositories">;
        organizationId: Id<"organizations">;
      },
      | {
          convexServer:
            | {
                codeRepositoryId?: Id<"codeRepositories">;
                hosting: "managed";
                team: number;
                url: string;
              }
            | {
                codeRepositoryId?: Id<"codeRepositories">;
                hosting: "selfHosted";
                url: string;
              };
          mayManageEnvironment: boolean;
          status: "allowed";
        }
      | { reason: string; status: "refused" }
    >;
    bindConvexServerToRegistered: FunctionReference<
      "mutation",
      "internal",
      { githubRepositoryId: string; organizationId: Id<"organizations"> },
      null
    >;
    convexServerOf: FunctionReference<
      "query",
      "internal",
      { organizationId: Id<"organizations"> },
      null | {
        convexServer?:
          | {
              codeRepositoryId?: Id<"codeRepositories">;
              hosting: "managed";
              team: number;
              url: string;
            }
          | {
              codeRepositoryId?: Id<"codeRepositories">;
              hosting: "selfHosted";
              url: string;
            };
        name: string;
      }
    >;
    creator: FunctionReference<
      "query",
      "internal",
      { name: string; sessionToken: string },
      | {
          accountId: Id<"accounts">;
          managedRefusal: null | string;
          status: "signedIn";
        }
      | { status: "notSignedIn" }
    >;
    deployTarget: FunctionReference<
      "query",
      "internal",
      {
        askedByAccountId?: Id<"accounts">;
        codeRepositoryId: Id<"codeRepositories">;
        organizationId: Id<"organizations">;
      },
      | {
          convexServer:
            | {
                codeRepositoryId?: Id<"codeRepositories">;
                hosting: "managed";
                team: number;
                url: string;
              }
            | {
                codeRepositoryId?: Id<"codeRepositories">;
                hosting: "selfHosted";
                url: string;
              };
          mayManageEnvironment: boolean;
          status: "allowed";
        }
      | { reason: string; status: "refused" }
    >;
    dnsTarget: FunctionReference<
      "query",
      "internal",
      { organizationId: Id<"organizations"> },
      null | {
        convexSiteHost?: string;
        name: string;
        organizationId: Id<"organizations">;
        uuid?: string;
      }
    >;
    dnsTargetsPage: FunctionReference<
      "query",
      "internal",
      { cursor: string | null },
      { cursor: string | null; organizationIds: Array<Id<"organizations">> }
    >;
    initializeMemberships: FunctionReference<"action", "internal", {}, null>;
    initializeMembershipsPage: FunctionReference<
      "mutation",
      "internal",
      { cursor: string | null },
      { cursor: string | null }
    >;
    insert: FunctionReference<
      "mutation",
      "internal",
      {
        convexServer:
          | {
              codeRepositoryId?: Id<"codeRepositories">;
              hosting: "managed";
              team: number;
              url: string;
            }
          | {
              codeRepositoryId?: Id<"codeRepositories">;
              hosting: "selfHosted";
              url: string;
            };
        createdByAccountId: Id<"accounts">;
        name: string;
        pendingConnectionId?: Id<"pendingGitHostConnections">;
        repository: {
          immutableId: string;
          name: string;
          owner: string;
          ownerImmutableId: string;
        };
        sessionToken?: string;
      },
      Id<"organizations">
    >;
    isNameTaken: FunctionReference<
      "query",
      "internal",
      { name: string },
      boolean
    >;
    memberServer: FunctionReference<
      "query",
      "internal",
      { name: string; sessionToken: string },
      {
        convexServer?:
          | {
              codeRepositoryId?: Id<"codeRepositories">;
              hosting: "managed";
              team: number;
              url: string;
            }
          | {
              codeRepositoryId?: Id<"codeRepositories">;
              hosting: "selfHosted";
              url: string;
            };
        role: "owner" | "member";
      }
    >;
    membershipCounts: FunctionReference<
      "action",
      "internal",
      {},
      {
        organizations: number;
        registeredWithOwner: number;
        withoutOwner: number;
      }
    >;
    membershipCountsPage: FunctionReference<
      "query",
      "internal",
      { cursor: string | null },
      {
        counts: {
          organizations: number;
          registeredWithOwner: number;
          withoutOwner: number;
        };
        cursor: string | null;
      }
    >;
    originByUuid: FunctionReference<
      "query",
      "internal",
      { uuid: string },
      null | { convexSiteUrl: string; name: string; uuid: string }
    >;
    ownedManagedServers: FunctionReference<
      "query",
      "internal",
      { sessionToken: string; team: number },
      | { managed: Array<{ name: string; url: string }>; status: "owner" }
      | { status: "ownsNone" }
      | { status: "notSignedIn" }
    >;
    preflightCreate: FunctionReference<
      "query",
      "internal",
      {
        hosting: "managed" | "selfHosted";
        name: string;
        pendingConnectionId?: Id<"pendingGitHostConnections">;
        repository: {
          immutableId: string;
          name: string;
          owner: string;
          ownerImmutableId: string;
        };
        sessionToken: string;
      },
      {
        accountId: Id<"accounts">;
        existingOrganizationId?: Id<"organizations">;
      }
    >;
    provisionOrgDns: FunctionReference<
      "action",
      "internal",
      { organizationId: Id<"organizations"> },
      | {
          domain: string;
          proxied: boolean;
          recordId: string;
          status: "created" | "updated" | "unchanged";
          target: string;
        }
      | { reason: string; status: "skipped" }
      | { reason: string; status: "failed" }
    >;
    reconcileAllOrgDns: FunctionReference<
      "action",
      "internal",
      {},
      {
        configured: boolean;
        created: number;
        failed: number;
        skipped: number;
        unchanged: number;
        updated: number;
      }
    >;
    recordConvexServer: FunctionReference<
      "mutation",
      "internal",
      {
        convexServer:
          | {
              codeRepositoryId?: Id<"codeRepositories">;
              hosting: "managed";
              team: number;
              url: string;
            }
          | {
              codeRepositoryId?: Id<"codeRepositories">;
              hosting: "selfHosted";
              url: string;
            };
        organizationId: Id<"organizations">;
      },
      null
    >;
    recordRegisteredOwner: FunctionReference<
      "mutation",
      "internal",
      { organizationName: string },
      boolean
    >;
    uuidOfName: FunctionReference<
      "query",
      "internal",
      { name: string },
      null | string
    >;
  };
  organizationSnapshots: {
    publish: FunctionReference<
      "mutation",
      "internal",
      {
        reading: {
          kind: "billing";
          month: number;
          organizationId: Id<"organizations">;
          sampledAt: number;
          target: { team: number; url: string };
          value:
            | {
                complete: boolean;
                lines: Array<{
                  included?: number;
                  label: string;
                  measuredOn?: number;
                  projectedCost?: number;
                  projectedValue?: number;
                  unit: string;
                  value?: number;
                }>;
                monthEndsAt: number;
                prices: { plan: string; readOn: string; url: string };
                projectedCost?: number;
                status: "measured";
              }
            | { status: "unavailable" };
        };
      },
      null
    >;
    refresh: FunctionReference<
      "action",
      "internal",
      { readsStorage: boolean },
      null
    >;
    targetsPage: FunctionReference<
      "mutation",
      "internal",
      { cursor: string | null; team: number },
      {
        cursor: string | null;
        targets: Array<{
          name: string;
          organizationId: Id<"organizations">;
          target: { team: number; url: string };
        }>;
      }
    >;
  };
  organizationStorage: {
    record: FunctionReference<
      "mutation",
      "internal",
      {
        organizationId: Id<"organizations">;
        storage: {
          database?: { bytes: number; measuredOn: number };
          file?: { bytes: number; measuredOn: number };
          search?: { bytes: number; measuredOn: number };
        };
        target: { team: number; url: string };
      },
      null
    >;
    recordAccess: FunctionReference<
      "mutation",
      "internal",
      {
        checkedAt: number;
        outcome:
          | { status: "accepted" }
          | { httpStatus: number; status: "refused" }
          | { reason: string; status: "failed" };
      },
      null
    >;
    refresh: FunctionReference<
      "action",
      "internal",
      {
        targets: Array<{
          name: string;
          organizationId: Id<"organizations">;
          target: { team: number; url: string };
        }>;
      },
      null
    >;
  };
  packageIndex: {
    insertNewNames: FunctionReference<
      "mutation",
      "internal",
      { firstSeenAt: number; names: Array<string> },
      number
    >;
    refresh: FunctionReference<"action", "internal", {}, number>;
    removeNamesNoLongerListed: FunctionReference<
      "mutation",
      "internal",
      { listed: Array<string>; namesSha256: string },
      Array<string>
    >;
    storedNamesSha256: FunctionReference<
      "query",
      "internal",
      {},
      string | null
    >;
  };
  pendingGitHostConnections: {
    bumpSignInPoll: FunctionReference<
      "mutation",
      "internal",
      { id: Id<"pendingGitHostSignIns">; pollAfterMs: number },
      null
    >;
    completeSignIn: FunctionReference<
      "mutation",
      "internal",
      {
        account: { id: string; name: string };
        accountId: Id<"accounts">;
        mount: string;
        packageName: string;
        refreshable: boolean;
        resources: Array<{ provider: string; resourceType: string }>;
        sealed: { keyVersion: number; sealed: string };
        signInId: Id<"pendingGitHostSignIns">;
        system: string;
        tokenExpiresAt: number | null;
      },
      Id<"pendingGitHostConnections">
    >;
    deleteConnection: FunctionReference<
      "mutation",
      "internal",
      { id: Id<"pendingGitHostConnections"> },
      null
    >;
    deleteSignIn: FunctionReference<
      "mutation",
      "internal",
      { id: Id<"pendingGitHostSignIns"> },
      null
    >;
    pruneExpired: FunctionReference<
      "mutation",
      "internal",
      {},
      { connections: number; signIns: number }
    >;
    readOwnedConnection: FunctionReference<
      "query",
      "internal",
      {
        pendingConnectionId: Id<"pendingGitHostConnections">;
        sessionToken: string;
      },
      | {
          connection: {
            account: { id: string; name: string };
            accountId: Id<"accounts">;
            expiresAt: number;
            id: Id<"pendingGitHostConnections">;
            mount: string;
            organizationId?: Id<"organizations">;
            packageName: string;
            sealed: { keyVersion: number; sealed: string };
            system: string;
          };
          status: "ok";
        }
      | { reason: string; status: "refused" }
    >;
    readSignIn: FunctionReference<
      "query",
      "internal",
      { accountId: Id<"accounts">; requestId: string; system: string },
      null | {
        accountId: Id<"accounts">;
        expiresAt: number;
        id: Id<"pendingGitHostSignIns">;
        pollAfterMs: number;
        requestId: string;
        sealedDeviceCode: { keyVersion: number; sealed: string };
        system: string;
        userCode: string;
        verificationUrl: string;
      }
    >;
    sessionAccount: FunctionReference<
      "query",
      "internal",
      { sessionToken: string },
      null | Id<"accounts">
    >;
    storeSignIn: FunctionReference<
      "mutation",
      "internal",
      {
        accountId: Id<"accounts">;
        expiresAt: number;
        pollAfterMs: number;
        requestId: string;
        sealedDeviceCode: { keyVersion: number; sealed: string };
        system: string;
        userCode: string;
        verificationUrl: string;
      },
      Id<"pendingGitHostSignIns">
    >;
  };
  pipelineSessions: {
    deleteSession: FunctionReference<
      "mutation",
      "internal",
      { id: Id<"pipelineSessions"> },
      null
    >;
    open: FunctionReference<
      "mutation",
      "internal",
      {
        caller: {
          environment: string;
          job: {
            eventName: "push" | "workflow_dispatch";
            jobWorkflowRef: string;
            ref: string;
            refProtected: boolean;
          };
          repository: { name: string; owner: string };
          repositoryId: string;
          repositoryOwnerId: string;
          workflowFile: string;
        };
        tokenHash: string;
      },
      | { expiresAt: number; joinedOrganization: boolean; status: "opened" }
      | { reason: string; status: "unregistered" }
    >;
    pipeline: FunctionReference<
      "query",
      "internal",
      { sessionToken: string },
      null | {
        codeRepositoryId: Id<"codeRepositories">;
        environment: string;
        job: {
          eventName: "push" | "workflow_dispatch";
          jobWorkflowRef: string;
          ref: string;
          refProtected: boolean;
        };
        organizationId: Id<"organizations">;
        repository: { name: string; owner: string };
        workflowFile: string;
      }
    >;
  };
  provision: {
    configuredImplementation: FunctionReference<
      "query",
      "internal",
      { kind: string; organizationId: Id<"organizations"> },
      { implementation: null | string; organizationName: string }
    >;
    personCaller: FunctionReference<
      "mutation",
      "internal",
      {
        pipeline?: {
          environment?: string;
          repository: { name: string; owner: string };
        };
        sessionToken: string;
      },
      | {
          accountId: Id<"accounts">;
          codeRepositoryId: Id<"codeRepositories">;
          environment?: string;
          organizationId: Id<"organizations">;
          repository: { name: string; owner: string };
          status: "allowed";
        }
      | { reason: string; status: "refused" }
    >;
  };
  provisioningAudit: {
    afterDeploy: FunctionReference<
      "action",
      "internal",
      { environment: string; sourceCommitSha: string },
      { checkedProvisioningRows: number; invalidProvisioningRows: number }
    >;
    inspectPage: FunctionReference<
      "query",
      "internal",
      { cursor: string | null },
      {
        checked: number;
        cursor: string | null;
        invalid: Array<{ implementation: string; kind: string }>;
      }
    >;
  };
  seed: {
    accountWithPasskey: FunctionReference<
      "mutation",
      "internal",
      {
        credentialId: string;
        passkeyCreatedAt: number;
        publicKey: string;
        webAuthnUserId: string;
      },
      { created: boolean; username: string }
    >;
    organization: FunctionReference<
      "mutation",
      "internal",
      { githubOwner?: { id: string; login: string }; organizationName: string },
      Id<"organizations">
    >;
    organizationWithRepository: FunctionReference<
      "mutation",
      "internal",
      {
        organizationName: string;
        repository: {
          name: string;
          owner: string;
          repositoryId: string;
          repositoryOwnerId: string;
        };
      },
      {
        codeRepositoryId: Id<"codeRepositories">;
        organizationId: Id<"organizations">;
      }
    >;
    resourceImplementation: FunctionReference<
      "mutation",
      "internal",
      { implementation: string; kind: string; organizationName: string },
      null
    >;
  };
  sessionSync: {
    configureOrganization: FunctionReference<
      "action",
      "internal",
      {
        deferInitialSync?: boolean;
        organizationId: Id<"organizations">;
        syncSecret?: string;
        syncUrlOverride?: string;
      },
      { syncSecret: string }
    >;
    drainOrganization: FunctionReference<
      "action",
      "internal",
      { organizationId: Id<"organizations"> },
      { delivered: number; failed: boolean }
    >;
    enqueueHeartbeats: FunctionReference<"mutation", "internal", {}, number>;
    finishDelivery: FunctionReference<
      "mutation",
      "internal",
      { organizationId: Id<"organizations"> },
      null
    >;
    markOutboxDelivered: FunctionReference<
      "mutation",
      "internal",
      {
        confirmed?: boolean;
        deliveredAt: number;
        organizationId: Id<"organizations">;
        outboxId: Id<"orgSessionSyncOutbox">;
        seq: number;
      },
      null
    >;
    markOutboxFailed: FunctionReference<
      "mutation",
      "internal",
      {
        now: number;
        organizationId: Id<"organizations">;
        outboxId: Id<"orgSessionSyncOutbox">;
      },
      null
    >;
    queueSnapshotRest: FunctionReference<
      "mutation",
      "internal",
      {
        organizationId: Id<"organizations">;
        outboxId: Id<"orgSessionSyncOutbox">;
      },
      "more" | "queued" | "gone"
    >;
    readPasskeysForSync: FunctionReference<
      "query",
      "internal",
      { accountId: Id<"accounts">; organizationId: Id<"organizations"> },
      | {
          passkeys: Array<{ credentialId: string; publicKey: string }>;
          status: "sync";
        }
      | { status: "skip" }
    >;
    readPendingOutbox: FunctionReference<
      "query",
      "internal",
      { now: number; organizationId: Id<"organizations"> },
      null | {
        entries: Array<{
          attempts: number;
          event:
            | { kind: "upsert"; sessionId: Id<"sessions"> }
            | { kind: "revoke"; revokedAt: number; sessionId: Id<"sessions"> }
            | {
                accountId: Id<"accounts">;
                kind: "revokeAccount";
                revokedAt: number;
              }
            | { kind: "heartbeat" }
            | {
                contents?: {
                  rest:
                    | { accountId: Id<"accounts">; kind: "afterAccount" }
                    | {
                        accountId: Id<"accounts">;
                        creationTime: number;
                        expiresAt: number;
                        kind: "afterSession";
                      }
                    | { kind: "queued" };
                  sessionIds: Array<Id<"sessions">>;
                };
                kind: "snapshot";
              }
            | { accountId: Id<"accounts">; kind: "syncPasskeys" };
          nextAttemptAt: number;
          outboxId: Id<"orgSessionSyncOutbox">;
          seq: number;
        }>;
        organizationName: string;
        sealedSyncSecret: string;
        syncSecretKeyVersion: number;
        syncUrl: string;
      }
    >;
    readSessionForUpsert: FunctionReference<
      "query",
      "internal",
      { organizationId: Id<"organizations">; sessionId: Id<"sessions"> },
      | {
          accountId: Id<"accounts">;
          deviceId?: Id<"linkedDevices">;
          deviceName?: string;
          expiresAt: number;
          orgMasterKeyVersion: number;
          passkeys: Array<{ credentialId: string; publicKey: string }>;
          sealedOrgMaster: string;
          sessionId: Id<"sessions">;
          status: "live";
        }
      | { revokedAt: number; status: "revoked" }
      | { status: "skip" }
    >;
    readSnapshotSessions: FunctionReference<
      "query",
      "internal",
      {
        organizationId: Id<"organizations">;
        outboxId: Id<"orgSessionSyncOutbox">;
      },
      | {
          sessions: Array<{
            accountId: Id<"accounts">;
            deviceId?: Id<"linkedDevices">;
            deviceName?: string;
            expiresAt: number;
            orgMasterKeyVersion: number;
            passkeys: Array<{ credentialId: string; publicKey: string }>;
            sealedOrgMaster: string;
            sessionId: Id<"sessions">;
          }>;
          status: "carries";
        }
      | { status: "gone" }
    >;
    recordConfiguration: FunctionReference<
      "mutation",
      "internal",
      {
        deferInitialSync?: boolean;
        organizationId: Id<"organizations">;
        sealedSyncSecret: string;
        syncSecretKeyVersion: number;
        syncUrlOverride?: string;
      },
      null
    >;
    resumeStalledDeliveries: FunctionReference<
      "mutation",
      "internal",
      {},
      number
    >;
  };
  signInRequests: {
    appendCaller: FunctionReference<
      "mutation",
      "internal",
      {
        caller: { executableNames?: Array<string>; programs: Array<string> };
        claimSecretHash: string;
        requestId: string;
      },
      "added" | "gone"
    >;
    approvalSubject: FunctionReference<
      "query",
      "internal",
      { requestId: string; sessionToken: string },
      { deviceId: Id<"linkedDevices">; requestId: Id<"signInRequests"> }
    >;
    approveFromDevice: FunctionReference<
      "mutation",
      "internal",
      {
        deviceId: Id<"linkedDevices">;
        passkeyId: Id<"passkeys">;
        requestId: Id<"signInRequests">;
        sessionToken: string;
        trustedMachineName?: string;
      },
      null
    >;
    claimServiceRequest: FunctionReference<
      "mutation",
      "internal",
      {
        claimSecretHash: string;
        expectedAccountId: Id<"accounts">;
        expectedServiceOrigin: string;
        requestId: string;
      },
      { status: "claimed" } | { status: "gone" }
    >;
    claimWithToken: FunctionReference<
      "mutation",
      "internal",
      {
        claimSecretHash: string;
        orgMasterKeyVersion?: number;
        requestId: string;
        sealedOrgMaster?: string;
        tokenHash: string;
      },
      | { status: "pending" }
      | { expiresAt: number; status: "approved" }
      | { status: "gone" }
    >;
    deleteRequest: FunctionReference<
      "mutation",
      "internal",
      { id: Id<"signInRequests"> },
      null
    >;
    machineKeyOf: FunctionReference<
      "query",
      "internal",
      { requestId: string },
      null | string
    >;
    openForMachine: FunctionReference<
      "action",
      "internal",
      {
        callers: Array<{
          executableNames?: Array<string>;
          programs: Array<string>;
        }>;
        ipAddress?: string;
        jiveVersion?: string;
        machine: { keyStorage: string; osName: string; publicKey: string };
        previousSessionToken?: string;
        signature: string;
        signedAt: number;
      },
      | {
          request: {
            approvalDevices: number;
            claimSecret: string;
            expiresAt: number;
            loginUrl: string;
            requestId: string;
          };
          status: "opened";
        }
      | { reason: string; status: "refused" }
    >;
    serviceClaimState: FunctionReference<
      "query",
      "internal",
      { claimSecretHash: string; requestId: string },
      | { status: "pending" }
      | { accountId: Id<"accounts">; serviceOrigin: string; status: "ready" }
      | { status: "gone" }
    >;
    store: FunctionReference<
      "mutation",
      "internal",
      {
        approvalLinkHash?: string;
        callers?: Array<{
          executableNames?: Array<string>;
          programs: Array<string>;
        }>;
        claimSecretHash: string;
        ipAddress?: string;
        jiveVersion?: string;
        location?: {
          city?: string;
          countryCode?: string;
          latitude: number;
          longitude: number;
          region?: string;
        };
        machine?: {
          keyName?: string;
          keyStorage: string;
          osName: string;
          publicKey: string;
        };
        previousSessionTokenHash?: string;
        service?: { origin: string; returnUrl: string };
      },
      { approvalDevices: number; expiresAt: number; requestId: string }
    >;
  };
  workflowCatalogIndex: {
    completionIndex: FunctionReference<"query", "internal", {}, string>;
    completionPage: FunctionReference<
      "query",
      "internal",
      { after: string; kind: "abstraction" | "connector" },
      Array<{ name: string; version?: string }>
    >;
    page: FunctionReference<
      "query",
      "internal",
      { after: string },
      Array<{
        metadata?:
          | {
              status: "ready";
              version: string;
              workflows: Array<{
                inputs?: Array<{
                  input:
                    | { _tag: "FreeText" }
                    | { _tag: "Choice"; options: Array<string> }
                    | { _tag: "Number" }
                    | { _tag: "Boolean" }
                    | { _tag: "Json" };
                  name: string;
                }>;
                name: string;
                resources: Array<{
                  name: string;
                  provider: string;
                  type: string;
                }>;
              }>;
            }
          | { status: "unavailable"; version: string | null };
        name: string;
      }>
    >;
    publish: FunctionReference<
      "mutation",
      "internal",
      {
        metadata:
          | {
              status: "ready";
              version: string;
              workflows: Array<{
                inputs?: Array<{
                  input:
                    | { _tag: "FreeText" }
                    | { _tag: "Choice"; options: Array<string> }
                    | { _tag: "Number" }
                    | { _tag: "Boolean" }
                    | { _tag: "Json" };
                  name: string;
                }>;
                name: string;
                resources: Array<{
                  name: string;
                  provider: string;
                  type: string;
                }>;
              }>;
            }
          | { status: "unavailable"; version: string | null };
        name: string;
        sampledAt: number;
      },
      null
    >;
    publishCompletion: FunctionReference<
      "mutation",
      "internal",
      {
        metadata:
          | {
              inputs: Array<{
                input:
                  | { _tag: "FreeText" }
                  | { _tag: "Choice"; options: Array<string> }
                  | { _tag: "Number" }
                  | { _tag: "Boolean" }
                  | { _tag: "Json" };
                name: string;
              }>;
              kind: "abstraction";
              version: string;
            }
          | {
              kind: "connector";
              methods: Array<{
                id: string;
                inputs: Array<{
                  input:
                    | { _tag: "FreeText" }
                    | { _tag: "Choice"; options: Array<string> }
                    | { _tag: "Number" }
                    | { _tag: "Boolean" }
                    | { _tag: "Json" };
                  name: string;
                }>;
              }>;
              version: string;
            }
          | { kind: "unavailable"; version: string };
        name: string;
        sampledAt: number;
      },
      null
    >;
  };
  workflowCatalogSync: {
    refresh: FunctionReference<"action", "internal", { after?: string }, null>;
    refreshCompletions: FunctionReference<
      "action",
      "internal",
      { after?: string; kind?: "abstraction" | "connector" },
      null
    >;
  };
};

export declare const components: {
  packageRegistryNpm: import("jive-connector-npm/_generated/component.js").ComponentApi<"packageRegistryNpm">;
  gitHostGithub: import("jive-connector-github/_generated/component.js").ComponentApi<"gitHostGithub">;
  taskBoardJira: import("jive-connector-jira/_generated/component.js").ComponentApi<"taskBoardJira">;
  backendHostConvex: import("jive-connector-convex/_generated/component.js").ComponentApi<"backendHostConvex">;
  domainHostCloudflare: import("jive-connector-cloudflare/_generated/component.js").ComponentApi<"domainHostCloudflare">;
  computeDigitalOcean: import("jive-connector-digitalocean/_generated/component.js").ComponentApi<"computeDigitalOcean">;
  accountKeys: import("../components/accountKeys/_generated/component.js").ComponentApi<"accountKeys">;
};
