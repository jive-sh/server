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
  accounts: {
    document: {
      billing?: {
        changedAt: number;
        status: "cardOnFile" | "paymentFailed" | "none";
      };
      chosenUsername?: string;
      createdAt: number;
      gitEmail?: string;
      gitUsername?: string;
      platformRole?: "admin";
      preferences?: {
        appearance?: "system" | "light" | "dark";
        tabStyle?: "flat" | "boxed";
        theme?: "ink" | "slate" | "paper" | "terminal" | "bloom" | "bold";
      };
      username: string;
      webAuthnUserId: string;
      _id: Id<"accounts">;
      _creationTime: number;
    };
    fieldPaths:
      | "_creationTime"
      | "_id"
      | "billing"
      | "billing.changedAt"
      | "billing.status"
      | "chosenUsername"
      | "createdAt"
      | "gitEmail"
      | "gitUsername"
      | "platformRole"
      | "preferences"
      | "preferences.appearance"
      | "preferences.tabStyle"
      | "preferences.theme"
      | "username"
      | "webAuthnUserId";
    indexes: {
      by_id: ["_id"];
      by_creation_time: ["_creationTime"];
      by_platform_role: ["platformRole", "_creationTime"];
      by_username: ["username", "_creationTime"];
    };
    searchIndexes: {};
    vectorIndexes: {};
  };
  approvalDevices: {
    document: {
      accountId: Id<"accounts">;
      createdAt: number;
      deviceId?: Id<"linkedDevices">;
      expoPushToken: string;
      label: string;
      _id: Id<"approvalDevices">;
      _creationTime: number;
    };
    fieldPaths:
      | "_creationTime"
      | "_id"
      | "accountId"
      | "createdAt"
      | "deviceId"
      | "expoPushToken"
      | "label";
    indexes: {
      by_id: ["_id"];
      by_creation_time: ["_creationTime"];
      by_account: ["accountId", "_creationTime"];
      by_device: ["deviceId", "_creationTime"];
      by_expo_push_token: ["expoPushToken", "_creationTime"];
    };
    searchIndexes: {};
    vectorIndexes: {};
  };
  codeRepositories: {
    document: {
      name: string;
      organizationId: Id<"organizations">;
      owner: string;
      repositoryId: string;
      repositoryOwnerId: string;
      _id: Id<"codeRepositories">;
      _creationTime: number;
    };
    fieldPaths:
      | "_creationTime"
      | "_id"
      | "name"
      | "organizationId"
      | "owner"
      | "repositoryId"
      | "repositoryOwnerId";
    indexes: {
      by_id: ["_id"];
      by_creation_time: ["_creationTime"];
      by_github_ids: ["repositoryId", "repositoryOwnerId", "_creationTime"];
      by_organization: ["organizationId", "_creationTime"];
    };
    searchIndexes: {};
    vectorIndexes: {};
  };
  connectionRequests: {
    document: {
      connector: "npm";
      expiresAt: number;
      organizationId: Id<"organizations">;
      requestHash: string;
      _id: Id<"connectionRequests">;
      _creationTime: number;
    };
    fieldPaths:
      | "_creationTime"
      | "_id"
      | "connector"
      | "expiresAt"
      | "organizationId"
      | "requestHash";
    indexes: {
      by_id: ["_id"];
      by_creation_time: ["_creationTime"];
      by_organization: ["organizationId", "_creationTime"];
      by_request_hash: ["requestHash", "_creationTime"];
    };
    searchIndexes: {};
    vectorIndexes: {};
  };
  connectorOAuthRequests: {
    document: {
      authorization: { keyVersion: number; sealed: string };
      expiresAt: number;
      inputs: Record<string, string>;
      managedTarget?: { name: string; url: string };
      organization: Id<"organizations">;
      owner: Id<"accounts">;
      redirectUri: string;
      requestId: string;
      session: Id<"sessions">;
      state:
        | {
            status: "waiting";
            verifier: { keyVersion: number; sealed: string };
          }
        | { status: "exchanging" }
        | { connectionId: string; status: "completed" }
        | { reason: string; status: "refused" };
      stateHash: string;
      system: string;
      _id: Id<"connectorOAuthRequests">;
      _creationTime: number;
    };
    fieldPaths:
      | "_creationTime"
      | "_id"
      | "authorization"
      | "authorization.keyVersion"
      | "authorization.sealed"
      | "expiresAt"
      | "inputs"
      | `inputs.${string}`
      | "managedTarget"
      | "managedTarget.name"
      | "managedTarget.url"
      | "organization"
      | "owner"
      | "redirectUri"
      | "requestId"
      | "session"
      | "state"
      | "state.connectionId"
      | "state.reason"
      | "state.status"
      | "state.verifier"
      | "state.verifier.keyVersion"
      | "state.verifier.sealed"
      | "stateHash"
      | "system";
    indexes: {
      by_id: ["_id"];
      by_creation_time: ["_creationTime"];
      by_intent: ["owner", "organization", "system", "_creationTime"];
      by_request: ["requestId", "_creationTime"];
      by_state: ["stateHash", "_creationTime"];
    };
    searchIndexes: {};
    vectorIndexes: {};
  };
  convexDashboardUsageAccess: {
    document: {
      checkedAt: number;
      outcome:
        | { status: "accepted" }
        | { httpStatus: number; status: "refused" }
        | { reason: string; status: "failed" };
      _id: Id<"convexDashboardUsageAccess">;
      _creationTime: number;
    };
    fieldPaths:
      | "_creationTime"
      | "_id"
      | "checkedAt"
      | "outcome"
      | "outcome.httpStatus"
      | "outcome.reason"
      | "outcome.status";
    indexes: {
      by_id: ["_id"];
      by_creation_time: ["_creationTime"];
    };
    searchIndexes: {};
    vectorIndexes: {};
  };
  deviceEvents: {
    document: {
      accountId: Id<"accounts">;
      at: number;
      callers?: Array<{
        executableNames?: Array<string>;
        programs: Array<string>;
      }>;
      decidedBySessionId?: Id<"sessions">;
      deviceId?: Id<"linkedDevices">;
      event: "signIn" | "request" | "phoneLink";
      expiredRequest?: {
        jiveVersion?: string;
        machine?: { keyName?: string; name: string; trusted: boolean };
      };
      ipAddress?: string;
      location?: {
        city?: string;
        countryCode?: string;
        latitude: number;
        longitude: number;
        region?: string;
      };
      outcome: "signedIn" | "pending" | "approved" | "refused" | "expired";
      requestId?: Id<"signInRequests">;
      sessionId?: Id<"sessions">;
      _id: Id<"deviceEvents">;
      _creationTime: number;
    };
    fieldPaths:
      | "_creationTime"
      | "_id"
      | "accountId"
      | "at"
      | "callers"
      | "decidedBySessionId"
      | "deviceId"
      | "event"
      | "expiredRequest"
      | "expiredRequest.jiveVersion"
      | "expiredRequest.machine"
      | "expiredRequest.machine.keyName"
      | "expiredRequest.machine.name"
      | "expiredRequest.machine.trusted"
      | "ipAddress"
      | "location"
      | "location.city"
      | "location.countryCode"
      | "location.latitude"
      | "location.longitude"
      | "location.region"
      | "outcome"
      | "requestId"
      | "sessionId";
    indexes: {
      by_id: ["_id"];
      by_creation_time: ["_creationTime"];
      by_account_device_and_outcome: [
        "accountId",
        "deviceId",
        "outcome",
        "at",
        "_creationTime",
      ];
      by_deciding_session: ["decidedBySessionId", "_creationTime"];
      by_device: ["deviceId", "at", "_creationTime"];
      by_request: ["requestId", "_creationTime"];
      by_session: ["sessionId", "_creationTime"];
      by_time: ["at", "_creationTime"];
    };
    searchIndexes: {};
    vectorIndexes: {};
  };
  feedbackActivity: {
    document: {
      accountId: Id<"accounts">;
      at: number;
      attempt?: { id: string; made: string };
      kind: "post" | "comment";
      _id: Id<"feedbackActivity">;
      _creationTime: number;
    };
    fieldPaths:
      | "_creationTime"
      | "_id"
      | "accountId"
      | "at"
      | "attempt"
      | "attempt.id"
      | "attempt.made"
      | "kind";
    indexes: {
      by_id: ["_id"];
      by_creation_time: ["_creationTime"];
      by_account_and_kind: ["accountId", "kind", "at", "_creationTime"];
      by_account_kind_and_attempt: [
        "accountId",
        "kind",
        "attempt.id",
        "_creationTime",
      ];
      by_time: ["at", "_creationTime"];
    };
    searchIndexes: {};
    vectorIndexes: {};
  };
  feedbackComments: {
    document: {
      authorId?: Id<"accounts">;
      body: string;
      createdAt: number;
      editedAt?: number;
      postId: Id<"feedbackPosts">;
      score: number;
      visible: boolean;
      _id: Id<"feedbackComments">;
      _creationTime: number;
    };
    fieldPaths:
      | "_creationTime"
      | "_id"
      | "authorId"
      | "body"
      | "createdAt"
      | "editedAt"
      | "postId"
      | "score"
      | "visible";
    indexes: {
      by_id: ["_id"];
      by_creation_time: ["_creationTime"];
      by_post_and_time: ["postId", "visible", "createdAt", "_creationTime"];
    };
    searchIndexes: {};
    vectorIndexes: {};
  };
  feedbackPosts: {
    document: {
      authorId?: Id<"accounts">;
      body: string;
      createdAt: number;
      editedAt?: number;
      packageName?: string;
      score: number;
      section: "platform" | "workflows" | "connectors" | "abstractions";
      title: string;
      visible: boolean;
      _id: Id<"feedbackPosts">;
      _creationTime: number;
    };
    fieldPaths:
      | "_creationTime"
      | "_id"
      | "authorId"
      | "body"
      | "createdAt"
      | "editedAt"
      | "packageName"
      | "score"
      | "section"
      | "title"
      | "visible";
    indexes: {
      by_id: ["_id"];
      by_creation_time: ["_creationTime"];
      by_section_and_score: [
        "section",
        "visible",
        "score",
        "createdAt",
        "_creationTime",
      ];
    };
    searchIndexes: {};
    vectorIndexes: {};
  };
  feedbackVotes: {
    document: {
      accountId: Id<"accounts">;
      target: Id<"feedbackPosts"> | Id<"feedbackComments">;
      vote: -1 | 1;
      _id: Id<"feedbackVotes">;
      _creationTime: number;
    };
    fieldPaths: "_creationTime" | "_id" | "accountId" | "target" | "vote";
    indexes: {
      by_id: ["_id"];
      by_creation_time: ["_creationTime"];
      by_target_and_account: ["target", "accountId", "_creationTime"];
    };
    searchIndexes: {};
    vectorIndexes: {};
  };
  linkedDevices: {
    document: {
      accountId: Id<"accounts">;
      appCrashReports?: Array<{
        at: number;
        kind: "workflow-render" | "uncaught-js" | "expo-recovery";
        release?: string;
        runtime: string;
        stack: Array<string>;
        updateId?: string;
      }>;
      firstSeenAt: number;
      keyStorage?: string;
      kind: "computer" | "phone" | "browser" | "unknown";
      lastCheckInAt?: number;
      lastIpAddress?: string;
      lastLocation?: {
        city?: string;
        countryCode?: string;
        latitude: number;
        longitude: number;
        region?: string;
      };
      lastSignedInAt?: number;
      nickname?: string;
      osName?: string;
      phoneLinkedAt?: number;
      publicKey?: string;
      running?: {
        app?: {
          channel?: string;
          runtime: string;
          update?: { id: string; publishedAt: number };
          updateCheck?: string;
        };
        release: string;
      };
      secretHash?: string;
      sessionAdmin?: boolean;
      signedOutAt?: number;
      trusted: boolean;
      _id: Id<"linkedDevices">;
      _creationTime: number;
    };
    fieldPaths:
      | "_creationTime"
      | "_id"
      | "accountId"
      | "appCrashReports"
      | "firstSeenAt"
      | "keyStorage"
      | "kind"
      | "lastCheckInAt"
      | "lastIpAddress"
      | "lastLocation"
      | "lastLocation.city"
      | "lastLocation.countryCode"
      | "lastLocation.latitude"
      | "lastLocation.longitude"
      | "lastLocation.region"
      | "lastSignedInAt"
      | "nickname"
      | "osName"
      | "phoneLinkedAt"
      | "publicKey"
      | "running"
      | "running.app"
      | "running.app.channel"
      | "running.app.runtime"
      | "running.app.update"
      | "running.app.update.id"
      | "running.app.update.publishedAt"
      | "running.app.updateCheck"
      | "running.release"
      | "secretHash"
      | "sessionAdmin"
      | "signedOutAt"
      | "trusted";
    indexes: {
      by_id: ["_id"];
      by_creation_time: ["_creationTime"];
      by_account: ["accountId", "_creationTime"];
      by_account_and_public_key: ["accountId", "publicKey", "_creationTime"];
      by_account_and_secret_hash: ["accountId", "secretHash", "_creationTime"];
      by_account_and_session_admin: [
        "accountId",
        "sessionAdmin",
        "_creationTime",
      ];
      by_kind: ["kind", "_creationTime"];
      by_session_admin: ["sessionAdmin", "_creationTime"];
    };
    searchIndexes: {};
    vectorIndexes: {};
  };
  machines: {
    document: {
      accountId: Id<"accounts">;
      firstApprovedAt: number;
      keyStorage: string;
      lastApprovedAt: number;
      lastLocation?: {
        city?: string;
        countryCode?: string;
        latitude: number;
        longitude: number;
        region?: string;
      };
      name: string;
      osName?: string;
      publicKey: string;
      trusted: boolean;
      _id: Id<"machines">;
      _creationTime: number;
    };
    fieldPaths:
      | "_creationTime"
      | "_id"
      | "accountId"
      | "firstApprovedAt"
      | "keyStorage"
      | "lastApprovedAt"
      | "lastLocation"
      | "lastLocation.city"
      | "lastLocation.countryCode"
      | "lastLocation.latitude"
      | "lastLocation.longitude"
      | "lastLocation.region"
      | "name"
      | "osName"
      | "publicKey"
      | "trusted";
    indexes: {
      by_id: ["_id"];
      by_creation_time: ["_creationTime"];
      by_account: ["accountId", "_creationTime"];
      by_account_and_public_key: ["accountId", "publicKey", "_creationTime"];
    };
    searchIndexes: {};
    vectorIndexes: {};
  };
  organizationCreations: {
    document: {
      accountId: Id<"accounts">;
      bootstrapQueued?: boolean;
      deploymentRequested: boolean;
      name: string;
      project?: { id: number; slug: string; team: number };
      projectRequested: boolean;
      _id: Id<"organizationCreations">;
      _creationTime: number;
    };
    fieldPaths:
      | "_creationTime"
      | "_id"
      | "accountId"
      | "bootstrapQueued"
      | "deploymentRequested"
      | "name"
      | "project"
      | "project.id"
      | "project.slug"
      | "project.team"
      | "projectRequested";
    indexes: {
      by_id: ["_id"];
      by_creation_time: ["_creationTime"];
      by_name: ["name", "_creationTime"];
    };
    searchIndexes: {};
    vectorIndexes: {};
  };
  organizationMemberships: {
    document: {
      accountId: Id<"accounts">;
      organizationId: Id<"organizations">;
      role: "owner" | "member";
      _id: Id<"organizationMemberships">;
      _creationTime: number;
    };
    fieldPaths:
      "_creationTime" | "_id" | "accountId" | "organizationId" | "role";
    indexes: {
      by_id: ["_id"];
      by_creation_time: ["_creationTime"];
      by_account: ["accountId", "_creationTime"];
      by_organization_and_account: [
        "organizationId",
        "accountId",
        "_creationTime",
      ];
      by_organization_and_role: ["organizationId", "role", "_creationTime"];
    };
    searchIndexes: {};
    vectorIndexes: {};
  };
  organizationRequiredResources: {
    document: {
      codeRepositoryId: Id<"codeRepositories">;
      name: string;
      organizationId: Id<"organizations">;
      provider: string;
      type: string;
      _id: Id<"organizationRequiredResources">;
      _creationTime: number;
    };
    fieldPaths:
      | "_creationTime"
      | "_id"
      | "codeRepositoryId"
      | "name"
      | "organizationId"
      | "provider"
      | "type";
    indexes: {
      by_id: ["_id"];
      by_creation_time: ["_creationTime"];
      by_organization_and_name: ["organizationId", "name", "_creationTime"];
    };
    searchIndexes: {};
    vectorIndexes: {};
  };
  organizations: {
    document: {
      awaitingFirstDeploy?: boolean;
      billingTier?: "free" | "pro" | "scale";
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
      createdByAccountId?: Id<"accounts">;
      firstDeployedAt?: number;
      githubOwner?: { id: string; login: string };
      membershipsInitialized?: boolean;
      name: string;
      ownerAccountId?: Id<"accounts">;
      paidByAccountId?: Id<"accounts">;
      pendingHandoffClaimedAt?: number;
      seeded?: boolean;
      templateBootstrap?:
        | { status: "queued"; url: string }
        | { claimedAt: number; status: "claimed"; url: string }
        | { status: "submitted"; workerId: string }
        | {
            reason:
              | "computeConfiguration"
              | "targetChanged"
              | "targetNotEmpty"
              | "targetVerificationFailed"
              | "workerRefused"
              | "workerResponseUnknown";
            status: "blocked" | "refused" | "unknown";
          };
      usageLimitsSync?:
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
      uuid?: string;
      _id: Id<"organizations">;
      _creationTime: number;
    };
    fieldPaths:
      | "_creationTime"
      | "_id"
      | "awaitingFirstDeploy"
      | "billingTier"
      | "convexServer"
      | "convexServer.codeRepositoryId"
      | "convexServer.hosting"
      | "convexServer.team"
      | "convexServer.url"
      | "createdByAccountId"
      | "firstDeployedAt"
      | "githubOwner"
      | "githubOwner.id"
      | "githubOwner.login"
      | "membershipsInitialized"
      | "name"
      | "ownerAccountId"
      | "paidByAccountId"
      | "pendingHandoffClaimedAt"
      | "seeded"
      | "templateBootstrap"
      | "templateBootstrap.claimedAt"
      | "templateBootstrap.reason"
      | "templateBootstrap.status"
      | "templateBootstrap.url"
      | "templateBootstrap.workerId"
      | "usageLimitsSync"
      | "usageLimitsSync.attemptedAt"
      | "usageLimitsSync.deploymentUrl"
      | "usageLimitsSync.reason"
      | "usageLimitsSync.status"
      | "usageLimitsSync.syncedAt"
      | "usageLimitsSync.tier"
      | "uuid";
    indexes: {
      by_id: ["_id"];
      by_creation_time: ["_creationTime"];
      by_github_owner_id: ["githubOwner.id", "_creationTime"];
      by_hosting_and_team: [
        "convexServer.hosting",
        "convexServer.team",
        "_creationTime",
      ];
      by_name: ["name", "_creationTime"];
      by_owner_account: ["ownerAccountId", "_creationTime"];
      by_uuid: ["uuid", "_creationTime"];
    };
    searchIndexes: {};
    vectorIndexes: {};
  };
  organizationSnapshots: {
    document: {
      billing?: {
        month: number;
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
      organizationId: Id<"organizations">;
      workflows?: any;
      _id: Id<"organizationSnapshots">;
      _creationTime: number;
    };
    fieldPaths:
      | "_creationTime"
      | "_id"
      | "billing"
      | "billing.month"
      | "billing.sampledAt"
      | "billing.target"
      | "billing.target.team"
      | "billing.target.url"
      | "billing.value"
      | "billing.value.complete"
      | "billing.value.lines"
      | "billing.value.monthEndsAt"
      | "billing.value.prices"
      | "billing.value.prices.plan"
      | "billing.value.prices.readOn"
      | "billing.value.prices.url"
      | "billing.value.projectedCost"
      | "billing.value.status"
      | "organizationId"
      | "workflows";
    indexes: {
      by_id: ["_id"];
      by_creation_time: ["_creationTime"];
      by_organization: ["organizationId", "_creationTime"];
    };
    searchIndexes: {};
    vectorIndexes: {};
  };
  organizationStorage: {
    document: {
      database?: { bytes: number; measuredOn: number };
      file?: { bytes: number; measuredOn: number };
      organizationId: Id<"organizations">;
      search?: { bytes: number; measuredOn: number };
      target: { team: number; url: string };
      _id: Id<"organizationStorage">;
      _creationTime: number;
    };
    fieldPaths:
      | "_creationTime"
      | "_id"
      | "database"
      | "database.bytes"
      | "database.measuredOn"
      | "file"
      | "file.bytes"
      | "file.measuredOn"
      | "organizationId"
      | "search"
      | "search.bytes"
      | "search.measuredOn"
      | "target"
      | "target.team"
      | "target.url";
    indexes: {
      by_id: ["_id"];
      by_creation_time: ["_creationTime"];
      by_organization: ["organizationId", "_creationTime"];
    };
    searchIndexes: {};
    vectorIndexes: {};
  };
  orgSessionSyncOutbox: {
    document: {
      attempts: number;
      createdAt: number;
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
      organizationId: Id<"organizations">;
      seq: number;
      _id: Id<"orgSessionSyncOutbox">;
      _creationTime: number;
    };
    fieldPaths:
      | "_creationTime"
      | "_id"
      | "attempts"
      | "createdAt"
      | "event"
      | "event.accountId"
      | "event.contents"
      | "event.contents.rest"
      | "event.contents.rest.accountId"
      | "event.contents.rest.creationTime"
      | "event.contents.rest.expiresAt"
      | "event.contents.rest.kind"
      | "event.contents.sessionIds"
      | "event.kind"
      | "event.revokedAt"
      | "event.sessionId"
      | "nextAttemptAt"
      | "organizationId"
      | "seq";
    indexes: {
      by_id: ["_id"];
      by_creation_time: ["_creationTime"];
      by_organization_and_seq: ["organizationId", "seq", "_creationTime"];
    };
    searchIndexes: {};
    vectorIndexes: {};
  };
  orgSessionSyncState: {
    document: {
      delivery?: { kind: "idle" } | { at: number; kind: "due" };
      lastConfirmedSeq: number;
      lastConfirmedSyncAt?: number;
      nextSeq: number;
      organizationId: Id<"organizations">;
      sealedSyncSecret: string;
      syncSecretKeyVersion: number;
      syncUrlOverride?: string;
      _id: Id<"orgSessionSyncState">;
      _creationTime: number;
    };
    fieldPaths:
      | "_creationTime"
      | "_id"
      | "delivery"
      | "delivery.at"
      | "delivery.kind"
      | "lastConfirmedSeq"
      | "lastConfirmedSyncAt"
      | "nextSeq"
      | "organizationId"
      | "sealedSyncSecret"
      | "syncSecretKeyVersion"
      | "syncUrlOverride";
    indexes: {
      by_id: ["_id"];
      by_creation_time: ["_creationTime"];
      by_delivery_and_due_at: ["delivery.kind", "delivery.at", "_creationTime"];
      by_delivery_and_last_confirmed_sync_at: [
        "delivery.kind",
        "lastConfirmedSyncAt",
        "_creationTime",
      ];
      by_organization: ["organizationId", "_creationTime"];
    };
    searchIndexes: {};
    vectorIndexes: {};
  };
  packageIndexFingerprint: {
    document: {
      namesSha256: string;
      _id: Id<"packageIndexFingerprint">;
      _creationTime: number;
    };
    fieldPaths: "_creationTime" | "_id" | "namesSha256";
    indexes: {
      by_id: ["_id"];
      by_creation_time: ["_creationTime"];
    };
    searchIndexes: {};
    vectorIndexes: {};
  };
  passkeys: {
    document: {
      accountId: Id<"accounts">;
      createdAt: number;
      credentialId: string;
      lastUsedAt?: number;
      name?: string;
      publicKey: string;
      _id: Id<"passkeys">;
      _creationTime: number;
    };
    fieldPaths:
      | "_creationTime"
      | "_id"
      | "accountId"
      | "createdAt"
      | "credentialId"
      | "lastUsedAt"
      | "name"
      | "publicKey";
    indexes: {
      by_id: ["_id"];
      by_creation_time: ["_creationTime"];
      by_account: ["accountId", "_creationTime"];
      by_credential_id: ["credentialId", "_creationTime"];
    };
    searchIndexes: {};
    vectorIndexes: {};
  };
  pendingGitHostConnections: {
    document: {
      account: { id: string; name: string };
      accountId: Id<"accounts">;
      createdAt: number;
      expiresAt: number;
      mount: string;
      organizationId?: Id<"organizations">;
      packageName: string;
      reach?: Array<string>;
      refreshable: boolean;
      resources: Array<{ provider: string; resourceType: string }>;
      sealed: { keyVersion: number; sealed: string };
      system: string;
      tokenExpiresAt: number | null;
      _id: Id<"pendingGitHostConnections">;
      _creationTime: number;
    };
    fieldPaths:
      | "_creationTime"
      | "_id"
      | "account"
      | "account.id"
      | "account.name"
      | "accountId"
      | "createdAt"
      | "expiresAt"
      | "mount"
      | "organizationId"
      | "packageName"
      | "reach"
      | "refreshable"
      | "resources"
      | "sealed"
      | "sealed.keyVersion"
      | "sealed.sealed"
      | "system"
      | "tokenExpiresAt";
    indexes: {
      by_id: ["_id"];
      by_creation_time: ["_creationTime"];
      by_account: ["accountId", "_creationTime"];
      by_expiry: ["expiresAt", "_creationTime"];
      by_organization: ["organizationId", "_creationTime"];
    };
    searchIndexes: {};
    vectorIndexes: {};
  };
  pendingGitHostSignIns: {
    document: {
      accountId: Id<"accounts">;
      createdAt: number;
      expiresAt: number;
      pollAfterMs: number;
      requestId: string;
      sealedDeviceCode: { keyVersion: number; sealed: string };
      system: string;
      userCode: string;
      verificationUrl: string;
      _id: Id<"pendingGitHostSignIns">;
      _creationTime: number;
    };
    fieldPaths:
      | "_creationTime"
      | "_id"
      | "accountId"
      | "createdAt"
      | "expiresAt"
      | "pollAfterMs"
      | "requestId"
      | "sealedDeviceCode"
      | "sealedDeviceCode.keyVersion"
      | "sealedDeviceCode.sealed"
      | "system"
      | "userCode"
      | "verificationUrl";
    indexes: {
      by_id: ["_id"];
      by_creation_time: ["_creationTime"];
      by_account_and_system: ["accountId", "system", "_creationTime"];
      by_expiry: ["expiresAt", "_creationTime"];
      by_request_id: ["requestId", "_creationTime"];
    };
    searchIndexes: {};
    vectorIndexes: {};
  };
  pipelineSessions: {
    document: {
      codeRepositoryId: Id<"codeRepositories">;
      createdAt: number;
      environment: string;
      expiresAt: number;
      job?: {
        eventName: "push" | "workflow_dispatch";
        jobWorkflowRef: string;
        ref: string;
        refProtected: boolean;
      };
      repository: { name: string; owner: string };
      tokenHash: string;
      workflowFile: string;
      _id: Id<"pipelineSessions">;
      _creationTime: number;
    };
    fieldPaths:
      | "_creationTime"
      | "_id"
      | "codeRepositoryId"
      | "createdAt"
      | "environment"
      | "expiresAt"
      | "job"
      | "job.eventName"
      | "job.jobWorkflowRef"
      | "job.ref"
      | "job.refProtected"
      | "repository"
      | "repository.name"
      | "repository.owner"
      | "tokenHash"
      | "workflowFile";
    indexes: {
      by_id: ["_id"];
      by_creation_time: ["_creationTime"];
      by_token_hash: ["tokenHash", "_creationTime"];
    };
    searchIndexes: {};
    vectorIndexes: {};
  };
  platformSettings: {
    document: {
      managedOrganizationsNeedBilling?: boolean;
      _id: Id<"platformSettings">;
      _creationTime: number;
    };
    fieldPaths: "_creationTime" | "_id" | "managedOrganizationsNeedBilling";
    indexes: {
      by_id: ["_id"];
      by_creation_time: ["_creationTime"];
    };
    searchIndexes: {};
    vectorIndexes: {};
  };
  publicPackageNames: {
    document: {
      completionMetadata?: {
        sampledAt: number;
        value:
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
      };
      firstSeenAt: number;
      kind: "abstraction" | "connector" | "resource-provider" | "workflow";
      name: string;
      workflowMetadata?: {
        sampledAt: number;
        value:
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
      };
      _id: Id<"publicPackageNames">;
      _creationTime: number;
    };
    fieldPaths:
      | "_creationTime"
      | "_id"
      | "completionMetadata"
      | "completionMetadata.sampledAt"
      | "completionMetadata.value"
      | "completionMetadata.value.inputs"
      | "completionMetadata.value.kind"
      | "completionMetadata.value.methods"
      | "completionMetadata.value.version"
      | "firstSeenAt"
      | "kind"
      | "name"
      | "workflowMetadata"
      | "workflowMetadata.sampledAt"
      | "workflowMetadata.value"
      | "workflowMetadata.value.status"
      | "workflowMetadata.value.version"
      | "workflowMetadata.value.workflows";
    indexes: {
      by_id: ["_id"];
      by_creation_time: ["_creationTime"];
      by_kind_and_name: ["kind", "name", "_creationTime"];
      by_name: ["name", "_creationTime"];
    };
    searchIndexes: {};
    vectorIndexes: {};
  };
  resourceImplementations: {
    document: {
      implementation: string;
      kind: string;
      organizationId: Id<"organizations">;
      _id: Id<"resourceImplementations">;
      _creationTime: number;
    };
    fieldPaths:
      "_creationTime" | "_id" | "implementation" | "kind" | "organizationId";
    indexes: {
      by_id: ["_id"];
      by_creation_time: ["_creationTime"];
      by_organization_and_kind: ["organizationId", "kind", "_creationTime"];
    };
    searchIndexes: {};
    vectorIndexes: {};
  };
  sessionEnds: {
    document: {
      expiresAt: number;
      sessionId: Id<"sessions">;
      _id: Id<"sessionEnds">;
      _creationTime: number;
    };
    fieldPaths: "_creationTime" | "_id" | "expiresAt" | "sessionId";
    indexes: {
      by_id: ["_id"];
      by_creation_time: ["_creationTime"];
      by_session: ["sessionId", "_creationTime"];
    };
    searchIndexes: {};
    vectorIndexes: {};
  };
  sessions: {
    document: {
      accountId: Id<"accounts">;
      addsPasskey?: { authorizedBy: Id<"passkeys">; until: number };
      createdAt: number;
      deviceId?: Id<"linkedDevices">;
      expiresAt: number;
      lastSyncedExpiresAt?: number;
      orgMasterKeyVersion?: number;
      origin: "browser" | "signInRequest";
      passkeyId?: Id<"passkeys">;
      passkeyProviderEnabled?: boolean;
      passkeyProviderUpdatedAt?: number;
      revokedAt?: number;
      sealedOrgMaster?: string;
      tokenHash: string;
      _id: Id<"sessions">;
      _creationTime: number;
    };
    fieldPaths:
      | "_creationTime"
      | "_id"
      | "accountId"
      | "addsPasskey"
      | "addsPasskey.authorizedBy"
      | "addsPasskey.until"
      | "createdAt"
      | "deviceId"
      | "expiresAt"
      | "lastSyncedExpiresAt"
      | "orgMasterKeyVersion"
      | "origin"
      | "passkeyId"
      | "passkeyProviderEnabled"
      | "passkeyProviderUpdatedAt"
      | "revokedAt"
      | "sealedOrgMaster"
      | "tokenHash";
    indexes: {
      by_id: ["_id"];
      by_creation_time: ["_creationTime"];
      by_account: ["accountId", "_creationTime"];
      by_account_and_expiry: ["accountId", "expiresAt", "_creationTime"];
      by_account_revocation_and_expiry: [
        "accountId",
        "revokedAt",
        "expiresAt",
        "_creationTime",
      ];
      by_device_and_expiry: ["deviceId", "expiresAt", "_creationTime"];
      by_device_revocation_and_expiry: [
        "deviceId",
        "revokedAt",
        "expiresAt",
        "_creationTime",
      ];
      by_token_hash: ["tokenHash", "_creationTime"];
    };
    searchIndexes: {};
    vectorIndexes: {};
  };
  signInRequests: {
    document: {
      addsPasskeyAuthorizedBy?: Id<"passkeys">;
      approvalLinkHash?: string;
      approvedAccountId?: Id<"accounts">;
      approvedAt?: number;
      approvedPasskeyId?: Id<"passkeys">;
      callers?: Array<{
        executableNames?: Array<string>;
        programs: Array<string>;
      }>;
      claimSecretHash: string;
      claimedAt?: number;
      expiresAt: number;
      forAccountId?: Id<"accounts">;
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
      openedBySessionId?: Id<"sessions">;
      previousDeviceId?: Id<"linkedDevices">;
      previousSignInAt?: number;
      refusedAt?: number;
      _id: Id<"signInRequests">;
      _creationTime: number;
    };
    fieldPaths:
      | "_creationTime"
      | "_id"
      | "addsPasskeyAuthorizedBy"
      | "approvalLinkHash"
      | "approvedAccountId"
      | "approvedAt"
      | "approvedPasskeyId"
      | "callers"
      | "claimedAt"
      | "claimSecretHash"
      | "expiresAt"
      | "forAccountId"
      | "ipAddress"
      | "jiveVersion"
      | "location"
      | "location.city"
      | "location.countryCode"
      | "location.latitude"
      | "location.longitude"
      | "location.region"
      | "machine"
      | "machine.keyName"
      | "machine.keyStorage"
      | "machine.osName"
      | "machine.publicKey"
      | "openedBySessionId"
      | "previousDeviceId"
      | "previousSignInAt"
      | "refusedAt";
    indexes: {
      by_id: ["_id"];
      by_creation_time: ["_creationTime"];
      by_approved_machine: [
        "approvedAccountId",
        "machine.publicKey",
        "_creationTime",
      ];
      by_asking_machine: ["forAccountId", "machine.publicKey", "_creationTime"];
      by_opening_session: ["openedBySessionId", "_creationTime"];
      by_previous_device: ["previousDeviceId", "_creationTime"];
    };
    searchIndexes: {};
    vectorIndexes: {};
  };
  usernames: {
    document: {
      accountId: Id<"accounts">;
      name: string;
      _id: Id<"usernames">;
      _creationTime: number;
    };
    fieldPaths: "_creationTime" | "_id" | "accountId" | "name";
    indexes: {
      by_id: ["_id"];
      by_creation_time: ["_creationTime"];
      by_account: ["accountId", "_creationTime"];
      by_name: ["name", "_creationTime"];
    };
    searchIndexes: {};
    vectorIndexes: {};
  };
  webAuthnChallenges: {
    document: {
      accountId?: Id<"accounts">;
      authorizedBy?: Id<"passkeys">;
      challengeHash: string;
      deviceId?: Id<"linkedDevices">;
      expiresAt: number;
      phoneLink?: true;
      purpose:
        | "registration"
        | "signIn"
        | "addPasskey"
        | "authorizeAddPasskey"
        | "linkPhone"
        | "removePasskey"
        | "enableSessionAdmin"
        | "approveAsSessionAdmin"
        | "sentSignUp";
      registration?: { username: string; webAuthnUserId: string };
      removes?: Id<"passkeys">;
      requestId?: Id<"signInRequests">;
      sessionId?: Id<"sessions">;
      _id: Id<"webAuthnChallenges">;
      _creationTime: number;
    };
    fieldPaths:
      | "_creationTime"
      | "_id"
      | "accountId"
      | "authorizedBy"
      | "challengeHash"
      | "deviceId"
      | "expiresAt"
      | "phoneLink"
      | "purpose"
      | "registration"
      | "registration.username"
      | "registration.webAuthnUserId"
      | "removes"
      | "requestId"
      | "sessionId";
    indexes: {
      by_id: ["_id"];
      by_creation_time: ["_creationTime"];
      by_challenge_hash: ["challengeHash", "_creationTime"];
      by_device: ["deviceId", "_creationTime"];
      by_request: ["requestId", "_creationTime"];
      by_session: ["sessionId", "_creationTime"];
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
