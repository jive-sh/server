import { signInCaller } from "./model/signInCallers";
import { connectorOAuthRequests } from "./model/connectorOAuth";
import { organizationSnapshot } from "./model/organizationSnapshot";
import { dashboardUsageAccess, organizationStorage } from "./model/organizationStorage";
import { activeFeedbackVote, feedbackKind, feedbackSection, feedbackTarget } from "./model/feedbackValues";
import { accountPreferences } from "./model/accountPreferences";
import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import { convexServer } from "./model/convexServers";
import { packageKind } from "./packageIndex";
import { completionMetadata } from "./model/completionIndex";
import { publishedWorkflowMetadata } from "./model/workflowCatalog";
import { platformRole } from "./model/platformRole";
import { accountBilling } from "./model/billing";
import { billingTier, storedUsageLimitsSync } from "./model/billingTierValidators";
import { organizationBootstrap } from "./model/organizationBootstrap";
import { sessionSyncDelivery, sessionSyncOutboxEvent } from "./model/sessionSyncValues";

/** Roughly where an address is (`model/ipLocation.ts`'s `CoarseLocation`). */
export const coarseLocation = v.object({
  city: v.optional(v.string()),
  region: v.optional(v.string()),
  countryCode: v.optional(v.string()),
  latitude: v.number(),
  longitude: v.number(),
});

/**
 * The code a phone's app or a browser's page runs: @jive-sh/app's release and, in the app, the APK's runtime version, the
 * EAS Update channel it listens on, and the update it launched (absent when it runs the APK's own code).
 */
export const runningVersion = v.object({
  release: v.string(),
  app: v.optional(
    v.object({
      runtime: v.string(),
      channel: v.optional(v.string()),
      update: v.optional(v.object({ id: v.string(), publishedAt: v.number() })),
      /** What its last finished update check ended in: `upToDate` only when the update server had nothing newer for it. */
      updateCheck: v.optional(v.string()),
    }),
  ),
});

/** One recent exception per diagnostic source, tied to the installation that reported it. */
export const appCrashReport = v.object({
  kind: v.union(v.literal("workflow-render"), v.literal("uncaught-js"), v.literal("expo-recovery")),
  at: v.number(),
  release: v.optional(v.string()),
  runtime: v.string(),
  updateId: v.optional(v.string()),
  stack: v.array(v.string()),
});

/** What a WebAuthn challenge was issued for (`webAuthnChallenges`); it is spent on nothing else. */
export const challengePurpose = v.union(
  v.literal("registration"),
  v.literal("signIn"),
  v.literal("addPasskey"),
  v.literal("authorizeAddPasskey"),
  v.literal("linkPhone"),
  v.literal("removePasskey"),
  v.literal("enableSessionAdmin"),
  v.literal("approveAsSessionAdmin"),
);

export const deviceKind = v.union(v.literal("computer"), v.literal("phone"), v.literal("browser"), v.literal("unknown"));
export const deviceEventKind = v.union(v.literal("signIn"), v.literal("request"), v.literal("phoneLink"));
export const deviceEventOutcome = v.union(v.literal("signedIn"), v.literal("pending"), v.literal("approved"), v.literal("refused"), v.literal("expired"));

/**
 * What the approval page of a request nobody answered showed that the rest of its history entry doesn't hold: how the
 * account knew the machine, absent for jive 0.12 or older, which names none, and the version of jive, when it said.
 */
export const expiredRequest = v.object({
  machine: v.optional(v.object({ name: v.string(), trusted: v.boolean(), keyName: v.optional(v.string()) })),
  jiveVersion: v.optional(v.string()),
});

/** A pipeline job's claims, kept on its session (`model/pipelineCaller.ts`'s `PipelineJob`). */
export const pipelineJob = v.object({
  ref: v.string(),
  refProtected: v.boolean(),
  eventName: v.union(v.literal("push"), v.literal("workflow_dispatch")),
  jobWorkflowRef: v.string(),
});

/**
 * Jive's core resources (design doc §3): organizations own code repositories and configure one implementation per
 * resource kind; people sign in to accounts with passkeys and act through sessions. Each resource's instances (an
 * npm package) are held in that resource's component, and the organization's npm connection in `accountKeys`.
 */
export default defineSchema({
  organizationSnapshots: defineTable(organizationSnapshot).index("by_organization", ["organizationId"]),
  organizationStorage: defineTable(organizationStorage).index("by_organization", ["organizationId"]),
  convexDashboardUsageAccess: defineTable(dashboardUsageAccess),
  publicPackageNames: defineTable({
    name: v.string(),
    kind: packageKind,
    firstSeenAt: v.number(),
    completionMetadata: v.optional(v.object({ sampledAt: v.number(), value: completionMetadata })),
    workflowMetadata: v.optional(v.object({ sampledAt: v.number(), value: publishedWorkflowMetadata })),
  })
    .index("by_name", ["name"])
    .index("by_kind_and_name", ["kind", "name"]),
  /**
   * At most one row: the SHA-256 of the sorted names the package index's last complete walk of npm found and stored.
   * A walk that finds the same names skips the database, so a minute with no change reads only this row.
   */
  packageIndexFingerprint: defineTable({ namesSha256: v.string() }),

  feedbackPosts: defineTable({
    authorId: v.optional(v.id("accounts")),
    section: feedbackSection,
    title: v.string(),
    body: v.string(),
    packageName: v.optional(v.string()),
    createdAt: v.number(),
    editedAt: v.optional(v.number()),
    visible: v.boolean(),
    score: v.number(),
  }).index("by_section_and_score", ["section", "visible", "score", "createdAt"]),

  feedbackComments: defineTable({
    authorId: v.optional(v.id("accounts")),
    postId: v.id("feedbackPosts"),
    body: v.string(),
    createdAt: v.number(),
    editedAt: v.optional(v.number()),
    visible: v.boolean(),
    score: v.number(),
  }).index("by_post_and_time", ["postId", "visible", "createdAt"]),

  feedbackVotes: defineTable({
    accountId: v.id("accounts"),
    target: feedbackTarget,
    vote: activeFeedbackVote,
  }).index("by_target_and_account", ["target", "accountId"]),

  feedbackActivity: defineTable({
    accountId: v.id("accounts"),
    kind: feedbackKind,
    at: v.number(),
    /** The `attemptId` its call named and the id of the post or comment it made, so a repeat makes no other. Absent when it named none. */
    attempt: v.optional(v.object({ id: v.string(), made: v.string() })),
  })
    .index("by_account_and_kind", ["accountId", "kind", "at"])
    .index("by_account_kind_and_attempt", ["accountId", "kind", "attempt.id"])
    .index("by_time", ["at"]),

  /** A permanent allocation fence. An uncertain external create is never retried by allocating again. */
  organizationCreations: defineTable({
    name: v.string(),
    accountId: v.id("accounts"),
    projectRequested: v.boolean(),
    project: v.optional(v.object({ id: v.number(), slug: v.string(), team: v.number() })),
    deploymentRequested: v.boolean(),
    /** Kept if the organization is deleted, so its deployment never gets a second bootstrap. */
    bootstrapQueued: v.optional(v.boolean()),
  }).index("by_name", ["name"]),
  /**
   * A person. `webAuthnUserId` is the WebAuthn user handle their passkeys were registered with (random, drawn
   * before the account exists), and `username`, the name given at sign-up, is derived from it and never changes.
   * `chosenUsername` is what the person set to be shown as instead (`model/usernames.ts`). `platformRole` is what the
   * account may do on Jive itself (`model/platformRole.ts`); neither name grants anything. `billing` is the account's
   * billing status as Jive's billing organization last reported it (`model/billing.ts`); absent until it reports one.
   */
  accounts: defineTable({
    username: v.string(),
    chosenUsername: v.optional(v.string()),
    gitUsername: v.optional(v.string()),
    gitEmail: v.optional(v.string()),
    preferences: v.optional(accountPreferences),
    webAuthnUserId: v.string(),
    createdAt: v.number(),
    platformRole: v.optional(platformRole),
    billing: v.optional(accountBilling),
  })
    .index("by_username", ["username"])
    .index("by_platform_role", ["platformRole"]),

  /** Settings for Jive itself, at most one row, written only by a deployment admin. An absent row or field is off. */
  platformSettings: defineTable({
    managedOrganizationsNeedBilling: v.optional(v.boolean()),
  }),

  /** Every username an account set, lower case. A row is never deleted, so a given-up name is nobody else's. */
  usernames: defineTable({
    name: v.string(),
    accountId: v.id("accounts"),
  })
    .index("by_name", ["name"])
    .index("by_account", ["accountId"]),

  /**
   * A passkey with relying party `jive.sh`. `publicKey` is the COSE key, base64url. No signature counter: synced
   * passkeys report zero, so a stored counter would only reject real sign-ins.
   */
  passkeys: defineTable({
    accountId: v.id("accounts"),
    credentialId: v.string(),
    publicKey: v.string(),
    createdAt: v.number(),
    /** What the person called it; absent until they name it. */
    name: v.optional(v.string()),
    /** When it last signed in or authorized a change; absent until it first does since 0.26.0. */
    lastUsedAt: v.optional(v.number()),
  })
    .index("by_credential_id", ["credentialId"])
    .index("by_account", ["accountId"]),

  /**
   * A single-use WebAuthn challenge, stored as its SHA-256. A registration challenge carries the user handle and
   * username its options were issued for, so the account created is the one the passkey was made for. The other
   * purposes but `signIn` each permit one change to an account's passkeys (`keychain.ts`) and carry the account and the
   * session they were issued to; an `addPasskey` one also carries the existing passkey that authorized it.
   *
   * A registration challenge that was spent leaves a `sentSignUp` row with its hash alone, which answers no ceremony: it
   * tells a sign-up sent again from one that expired.
   */
  webAuthnChallenges: defineTable({
    challengeHash: v.string(),
    purpose: v.union(challengePurpose, v.literal("sentSignUp")),
    registration: v.optional(v.object({ webAuthnUserId: v.string(), username: v.string() })),
    accountId: v.optional(v.id("accounts")),
    sessionId: v.optional(v.id("sessions")),
    authorizedBy: v.optional(v.id("passkeys")),
    /** Options a phone link's session asked for: adding with them spends that session's one permission. */
    phoneLink: v.optional(v.literal(true)),
    /** The one passkey a `removePasskey` challenge removes. */
    removes: v.optional(v.id("passkeys")),
    deviceId: v.optional(v.id("linkedDevices")),
    requestId: v.optional(v.id("signInRequests")),
    expiresAt: v.number(),
  })
    .index("by_challenge_hash", ["challengeHash"])
    .index("by_session", ["sessionId"])
    .index("by_device", ["deviceId"])
    .index("by_request", ["requestId"]),

  /**
   * A session: what every call is made with (Alex, 2026-10-28: "There's a session token. That's it"). Only the
   * token's SHA-256 is stored. `origin` says how it was opened: a passkey ceremony in a browser, or a program (a
   * CLI or daemon) claiming a sign-in request a person approved with a passkey.
   */
  sessions: defineTable({
    accountId: v.id("accounts"),
    tokenHash: v.string(),
    origin: v.union(v.literal("browser"), v.literal("signInRequest")),
    createdAt: v.number(),
    expiresAt: v.number(),
    revokedAt: v.optional(v.number()),
    /** The device that holds it (`linkedDevices`). Absent only on sessions opened before 0.26.0 that had ended by then. */
    deviceId: v.optional(v.id("linkedDevices")),
    /** The passkey that opened it, approved the request it was claimed from, or last removed another from it; absent on one opened before 0.26.0 when more than one could have. */
    passkeyId: v.optional(v.id("passkeys")),
    /** Present on a session a phone link opened (`keychain:openPhoneLink`): it may add one passkey until then. */
    addsPasskey: v.optional(v.object({ authorizedBy: v.id("passkeys"), until: v.number() })),
    /** Whether the native app holding this session reported Jive enabled as an OS passkey provider on its device. */
    passkeyProviderEnabled: v.optional(v.boolean()),
    /** When this session last reported its OS passkey provider status. */
    passkeyProviderUpdatedAt: v.optional(v.number()),
    /** Sealed intermediate master (`HMAC-SHA256(sessionToken, "jive-org-master-v1")`) for deriving per-org session token hashes without storing the raw `sessionToken`. */
    sealedOrgMaster: v.optional(v.string()),
    /** Version of `CONNECTION_KEY` that sealed `sealedOrgMaster`. */
    orgMasterKeyVersion: v.optional(v.number()),
    /** Last `expiresAt` value pushed to subscribed organizations for coarse 6-hour renewal sync. */
    lastSyncedExpiresAt: v.optional(v.number()),
  })
    .index("by_token_hash", ["tokenHash"])
    .index("by_account", ["accountId"])
    .index("by_account_and_expiry", ["accountId", "expiresAt"])
    .index("by_device_and_expiry", ["deviceId", "expiresAt"])
    .index("by_account_revocation_and_expiry", ["accountId", "revokedAt", "expiresAt"])
    .index("by_device_revocation_and_expiry", ["deviceId", "revokedAt", "expiresAt"]),

  /**
   * A device signed in to an account (`model/linkedDevices.ts`): a computer by the machine key `jive-daemon` proves, a
   * phone or browser by a secret only it holds, and any sign-in that proves neither as a row of its own. Everything but
   * the dates is absent until the device reports it.
   */
  linkedDevices: defineTable({
    accountId: v.id("accounts"),
    kind: deviceKind,
    /** The name the person gave it. */
    nickname: v.optional(v.string()),
    /** What it calls itself (`Alex's MacBook Pro`, `Pixel 10 Pro`, `Chrome on macOS`). */
    osName: v.optional(v.string()),
    /** A computer's machine key, base64url of the raw P-256 point. */
    publicKey: v.optional(v.string()),
    /** Where that key's private half lives: `secure-enclave`, `tpm` or `file`. */
    keyStorage: v.optional(v.string()),
    /** Whether the person trusts the computer: a label only. Every sign-in still needs their approval. */
    trusted: v.boolean(),
    /** Absent only until the existing remote approval settings are migrated. */
    sessionAdmin: v.optional(v.boolean()),
    /** The SHA-256 of the secret a phone's app or a browser profile keeps. */
    secretHash: v.optional(v.string()),
    /** When an account's passkey let this phone in through a phone link (`keychain:openPhoneLink`). */
    phoneLinkedAt: v.optional(v.number()),
    /** When a person last signed it out: no session opened or approved by then lives on, and none names it to a new request. */
    signedOutAt: v.optional(v.number()),
    firstSeenAt: v.number(),
    lastSignedInAt: v.optional(v.number()),
    lastCheckInAt: v.optional(v.number()),
    lastIpAddress: v.optional(v.string()),
    lastLocation: v.optional(coarseLocation),
    /** What code a phone's app or a browser's page ran at its last check-in that said (`runningVersion` in @jive-sh/app). */
    running: v.optional(runningVersion),
    appCrashReports: v.optional(v.array(appCrashReport)),
  })
    .index("by_account", ["accountId"])
    .index("by_account_and_public_key", ["accountId", "publicKey"])
    .index("by_account_and_secret_hash", ["accountId", "secretHash"])
    .index("by_account_and_session_admin", ["accountId", "sessionAdmin"])
    .index("by_kind", ["kind"])
    .index("by_session_admin", ["sessionAdmin"]),

  /** An entry of a device's login history (`model/deviceEvents.ts`). */
  deviceEvents: defineTable({
    accountId: v.id("accounts"),
    /** Absent while a request waits from a device the account has never let in. */
    deviceId: v.optional(v.id("linkedDevices")),
    at: v.number(),
    event: deviceEventKind,
    outcome: deviceEventOutcome,
    /** Present on a sign-in: the session it opened. */
    sessionId: v.optional(v.id("sessions")),
    /** Present on a request. The request itself is deleted when it expires, so what the history shows is kept here. */
    requestId: v.optional(v.id("signInRequests")),
    callers: v.optional(v.array(signInCaller)),
    ipAddress: v.optional(v.string()),
    location: v.optional(coarseLocation),
    /**
     * Present only on a request that expired with nobody having approved, refused or claimed it, which its account can still
     * read (`signInRequests:describeExpired`). Absent on one another account approved, and on those from before it was kept.
     */
    expiredRequest: v.optional(expiredRequest),
    /** The session the approving passkey opened or acted in, whose device approved it. */
    decidedBySessionId: v.optional(v.id("sessions")),
  })
    .index("by_device", ["deviceId", "at"])
    .index("by_account_device_and_outcome", ["accountId", "deviceId", "outcome", "at"])
    .index("by_request", ["requestId"])
    .index("by_session", ["sessionId"])
    .index("by_deciding_session", ["decidedBySessionId"])
    .index("by_time", ["at"]),

  /**
   * A code repository's pipeline session, opened by exchanging a deploy job's GitHub Actions ID token
   * (`pipelineSessions:signIn`). A table of its own because it acts as a code repository, not a person: it holds no
   * account, and carries the job's checked claims that provisioning acts on. Only the token's SHA-256 is stored;
   * each row is deleted when it expires.
   */
  pipelineSessions: defineTable({
    codeRepositoryId: v.id("codeRepositories"),
    tokenHash: v.string(),
    repository: v.object({ owner: v.string(), name: v.string() }),
    environment: v.string(),
    workflowFile: v.string(),
    /** The job's claims each capability decides from (`model/pipelineCaller.ts`'s `PipelineJob`). Absent only on sessions opened before 0.18.0, which open nothing and lapse within the hour. */
    job: v.optional(pipelineJob),
    createdAt: v.number(),
    expiresAt: v.number(),
  }).index("by_token_hash", ["tokenHash"]),

  /**
   * A program on a person's machine waiting to be signed in: it opens the request and keeps the claim secret
   * (stored as its SHA-256), the person approves it on its own login link with a passkey, and the
   * program claims a session of its own.
   */
  signInRequests: defineTable({
    claimSecretHash: v.string(),
    approvalLinkHash: v.optional(v.string()),
    approvedAccountId: v.optional(v.id("accounts")),
    /** The passkey that opened this request as a phone link: the session claimed with it may add one passkey. */
    addsPasskeyAuthorizedBy: v.optional(v.id("passkeys")),
    /** The session that opened this request as a phone link. */
    openedBySessionId: v.optional(v.id("sessions")),
    /** When a person of the account it is for refused it; it is then approved and claimed by nobody. */
    refusedAt: v.optional(v.number()),
    approvedAt: v.optional(v.number()),
    /** The passkey that approved it. */
    approvedPasskeyId: v.optional(v.id("passkeys")),
    /** The device whose session the opener named as its last one. */
    previousDeviceId: v.optional(v.id("linkedDevices")),
    claimedAt: v.optional(v.number()),
    expiresAt: v.number(),
    /**
     * The machine that opened the request, which proved it holds the private half of `publicKey` (`model/machineKeys.ts`)
     * and must prove it again to claim. Absent only for a request opened by jive 0.12 or older, which has no machine key.
     */
    machine: v.optional(
      v.object({
        /** Base64url of the raw uncompressed P-256 point (65 bytes). */
        publicKey: v.string(),
        /** What the machine's operating system calls it (`Alex's MacBook Pro`). */
        osName: v.string(),
        /** Where the private key lives: `secure-enclave`, `tpm` or `file`. */
        keyStorage: v.string(),
        /** Three words from the key's SHA-256 (`model/naming.ts`), shown beside the nickname. Absent on requests opened before 0.14. */
        keyName: v.optional(v.string()),
      }),
    ),
    /**
     * One entry per program that asked the machine's `jive-daemon` to sign in while this request waited, each its
     * process chain in executableNames, direct caller last. Legacy programs can include arguments and must not be displayed.
     */
    callers: v.optional(v.array(signInCaller)),
    /** The version of jive that opened it, as it says; absent from one that doesn't say. */
    jiveVersion: v.optional(v.string()),
    /** The address the request was opened from, as Convex's edge reported it; absent when it reported none. */
    ipAddress: v.optional(v.string()),
    /** Roughly where `ipAddress` is (`model/ipLocation.ts`): city, region, country and coordinates to a tenth of a degree. */
    location: v.optional(coarseLocation),
    /**
     * When the session the program named was opened: the one clue to which machine an old jive's request (no machine
     * key, no address) comes from, since that is when the machine last signed in.
     */
    previousSignInAt: v.optional(v.number()),
    /** The account whose phones the request was pushed to, named by the program's last session; it decides which machine name and trust label the request shows. */
    forAccountId: v.optional(v.id("accounts")),
    /**
     * A registered `*.jive.sh` service that opened this request (`signInRequests:openForService`,
     * `model/serviceSignIn.ts`). `origin` is checked against the server's registered list on open, describe, approval,
     * and claim; `returnUrl` is validated to be an `https:` URL on that exact origin. Claiming yields a short-lived
     * ES256 proof token and never creates a user session.
     */
    service: v.optional(
      v.object({
        origin: v.string(),
        returnUrl: v.string(),
      }),
    ),
  })
    .index("by_previous_device", ["previousDeviceId"])
    .index("by_opening_session", ["openedBySessionId"])
    .index("by_asking_machine", ["forAccountId", "machine.publicKey"])
    .index("by_approved_machine", ["approvedAccountId", "machine.publicKey"]),

  /** Where machines were kept before 0.26.0; the deploy moves every row to `linkedDevices` and nothing writes here. */
  machines: defineTable({
    accountId: v.id("accounts"),
    publicKey: v.string(),
    /** The nickname the person gave the machine when trusting or renaming it, or its OS name until then. */
    name: v.string(),
    trusted: v.boolean(),
    keyStorage: v.string(),
    /** What the machine's operating system calls it, as its last approved request said; Trust starts the nickname from it. Absent on machines last approved before 0.17. */
    osName: v.optional(v.string()),
    /** Roughly where the machine's last approved request came from (`model/ipLocation.ts`); absent when that address could not be placed, or before 0.17. */
    lastLocation: v.optional(coarseLocation),
    firstApprovedAt: v.number(),
    lastApprovedAt: v.number(),
  })
    .index("by_account_and_public_key", ["accountId", "publicKey"])
    .index("by_account", ["accountId"]),

  /**
   * A phone that approves the account's program sign-ins: the Jive app on it, signed in, turned on phone approval
   * and registered its Expo push token. Each sign-in request opened for the account is pushed to it
   * (`approvalDevices.ts`). A token Expo reports as no longer registered is deleted.
   */
  approvalDevices: defineTable({
    accountId: v.id("accounts"),
    expoPushToken: v.string(),
    /** What the phone calls itself (`Pixel 9`), shown in the account's device list. */
    label: v.string(),
    createdAt: v.number(),
    /** The phone it is. Absent only until the 0.26.0 deploy gives the row one. */
    deviceId: v.optional(v.id("linkedDevices")),
  })
    .index("by_account", ["accountId"])
    .index("by_expo_push_token", ["expoPushToken"])
    .index("by_device", ["deviceId"]),

  /**
   * An organization. `githubOwner` is the GitHub organization or user it is bound to, by GitHub's immutable id: a
   * repository that account owns joins this organization on its pipeline's first sign-in (`model/pipelineSessions.ts`).
   * Absent for an organization whose repositories are each registered by hand. `convexServer` is the organization's
   * Convex server, managed or self-hosted (`model/convexServers.ts`); absent until it has one.
   */
  organizationMemberships: defineTable({
    organizationId: v.id("organizations"),
    accountId: v.id("accounts"),
    role: v.union(v.literal("owner"), v.literal("member")),
  })
    .index("by_account", ["accountId"])
    .index("by_organization_and_account", ["organizationId", "accountId"])
    .index("by_organization_and_role", ["organizationId", "role"]),

  organizations: defineTable({
    /** Once migrated, a revoked membership must never be recreated from the legacy owner field. */
    membershipsInitialized: v.optional(v.boolean()),
    name: v.string(),
    /** Immutable RFC-4122 lowercase UUID identifying this organization (`<uuid>.org.jive.sh`). */
    uuid: v.optional(v.string()),
    githubOwner: v.optional(v.object({ id: v.string(), login: v.string() })),
    convexServer: v.optional(convexServer),
    /** Legacy field from before 0.74.0; nothing writes here. Kept for existing production documents. */
    templateBootstrap: v.optional(organizationBootstrap),
    /** True on organizations created since 0.74.0 until their bound repository's first deploy completes (`organizationHandoff:markDeployed`). */
    awaitingFirstDeploy: v.optional(v.boolean()),
    /** When the organization's bound deploying repository first completed a deploy (`organizationHandoff:markDeployed`). */
    firstDeployedAt: v.optional(v.number()),
    /** When the organization's single-use pending `git-host` connector handoff was claimed by its deploying repository. */
    pendingHandoffClaimedAt: v.optional(v.number()),
    /** The account that created it with `organizations:create`, since 0.22.3. */
    createdByAccountId: v.optional(v.id("accounts")),
    /**
     * The account that owns it and may act for it (`model/organizationOwner.ts`): its creator, or for a registered
     * organization the account a deploy recorded. Absent, no one's session acts for it.
     */
    ownerAccountId: v.optional(v.id("accounts")),
    /**
     * The account that pays for a managed organization's server (`model/billing.ts`): its creator, when that account
     * created it with billing details on file. Absent, Jive pays: a server created by a platform admin, or before 0.65.0.
     */
    paidByAccountId: v.optional(v.id("accounts")),
    /** Made by a deploy's registration (`seed.ts`), since 0.22.3: the only rows a later registration adopts. */
    seeded: v.optional(v.boolean()),
    /** Assigned Convex usage-limit tier (`model/billingTiers.ts`). Absent defaults to preconfigured tier or `free`. */
    billingTier: v.optional(billingTier),
    /** Latest Convex Deployment Usage Limits sync outcome for this organization's managed server. */
    usageLimitsSync: v.optional(storedUsageLimitsSync),
  })
    .index("by_name", ["name"])
    .index("by_uuid", ["uuid"])
    .index("by_github_owner_id", ["githubOwner.id"])
    .index("by_owner_account", ["ownerAccountId"])
    .index("by_hosting_and_team", ["convexServer.hosting", "convexServer.team"]),

  /**
   * A person's single-use permission to store an organization's npm connection, issued by an internal action (so
   * only a deployment admin gets one) and redeemed by `connections:completeNpmConnection`, which lets the
   * credential travel in an HTTPS body instead of a command line. Only the SHA-256 of the id is stored.
   */
  connectorOAuthRequests,
  connectionRequests: defineTable({
    organizationId: v.id("organizations"),
    connector: v.literal("npm"),
    requestHash: v.string(),
    expiresAt: v.number(),
  })
    .index("by_request_hash", ["requestHash"])
    .index("by_organization", ["organizationId"]),

  /**
   * A GitHub repository registered to an organization by its immutable ids, which is what lets its pipelines'
   * ID tokens in (§4, §6). `owner` and `name` are what npm's trusted publisher names; they can change on GitHub,
   * the ids cannot.
   */
  codeRepositories: defineTable({
    organizationId: v.id("organizations"),
    repositoryId: v.string(),
    repositoryOwnerId: v.string(),
    owner: v.string(),
    name: v.string(),
  })
    .index("by_github_ids", ["repositoryId", "repositoryOwnerId"])
    .index("by_organization", ["organizationId"]),

  /**
   * Short-lived pending `git-host` connector device sign-in requests started before an organization exists.
   * Scoped strictly to `accountId`; `sealedDeviceCode` is sealed under `@jive-sh/server`'s `deploymentKey()`.
   */
  pendingGitHostSignIns: defineTable({
    accountId: v.id("accounts"),
    system: v.string(),
    requestId: v.string(),
    sealedDeviceCode: v.object({ sealed: v.string(), keyVersion: v.number() }),
    verificationUrl: v.string(),
    userCode: v.string(),
    pollAfterMs: v.number(),
    createdAt: v.number(),
    expiresAt: v.number(),
  })
    .index("by_request_id", ["requestId"])
    .index("by_account_and_system", ["accountId", "system"])
    .index("by_expiry", ["expiresAt"]),

  /**
   * Short-lived (30-minute TTL) `git-host` connections completed during organization creation, sealed under
   * `@jive-sh/server`'s `deploymentKey()`. Attached to the new organization on `organizations:create`, claimed once by
   * the organization's bound deploying repository's OIDC deploy job (`organizationHandoff:claimPendingConnection`), and
   * immediately deleted on claim or expiry.
   */
  pendingGitHostConnections: defineTable({
    accountId: v.id("accounts"),
    system: v.string(),
    mount: v.string(),
    packageName: v.string(),
    account: v.object({ id: v.string(), name: v.string() }),
    sealed: v.object({ sealed: v.string(), keyVersion: v.number() }),
    tokenExpiresAt: v.union(v.number(), v.null()),
    refreshable: v.boolean(),
    resources: v.array(v.object({ provider: v.string(), resourceType: v.string() })),
    createdAt: v.number(),
    expiresAt: v.number(),
    organizationId: v.optional(v.id("organizations")),
    reach: v.optional(v.array(v.string())),
  })
    .index("by_account", ["accountId"])
    .index("by_organization", ["organizationId"])
    .index("by_expiry", ["expiresAt"]),

  /**
   * Legacy table from before 0.74.0; nothing writes here. Kept for existing production documents.
   */
  organizationRequiredResources: defineTable({
    organizationId: v.id("organizations"),
    name: v.string(),
    provider: v.string(),
    type: v.string(),
    codeRepositoryId: v.id("codeRepositories"),
  }).index("by_organization_and_name", ["organizationId", "name"]),

  /**
   * The one implementation an organization configured for a resource kind (Alex, 2026-11-01: "it should probably
   * only be provisioning the abstract. so `jive provision connector-package-registry` and then it talks to the jive org
   * which should have one impl configured"). `kind` is the provisioning resource kind (`connector-package-registry`),
   * `implementation` the resource package (`jive-connector-package-registry-npm`).
   */
  resourceImplementations: defineTable({
    organizationId: v.id("organizations"),
    kind: v.string(),
    implementation: v.string(),
  }).index("by_organization_and_kind", ["organizationId", "kind"]),

  /** Per-organization session push-sync cursor, sealed shared push secret, and last confirmed delivery timestamp. */
  orgSessionSyncState: defineTable({
    organizationId: v.id("organizations"),
    nextSeq: v.number(),
    lastConfirmedSeq: v.number(),
    lastConfirmedSyncAt: v.optional(v.number()),
    sealedSyncSecret: v.string(),
    syncSecretKeyVersion: v.number(),
    syncUrlOverride: v.optional(v.string()),
    /**
     * Whether a delivery of the outbox is under way (`sessionSyncDelivery`): heartbeats go to the idle organizations, and
     * a delivery due a minute ago is restarted. Absent only on a row from before 0.81.0 that neither job has read yet; each
     * records it (`NO_DELIVERY_RECORDED_BELOW`).
     */
    delivery: v.optional(sessionSyncDelivery),
  })
    .index("by_organization", ["organizationId"])
    .index("by_delivery_and_last_confirmed_sync_at", ["delivery.kind", "lastConfirmedSyncAt"])
    .index("by_delivery_and_due_at", ["delivery.kind", "delivery.at"]),

  /** Transactional per-organization outbox for reliable ordered session sync delivery. */
  orgSessionSyncOutbox: defineTable({
    organizationId: v.id("organizations"),
    seq: v.number(),
    event: sessionSyncOutboxEvent,
    attempts: v.number(),
    nextAttemptAt: v.number(),
    createdAt: v.number(),
  }).index("by_organization_and_seq", ["organizationId", "seq"]),
});
