import { v, type Infer } from "convex/values";
import { Effect, Option, Result, Schema } from "effect";
import { components, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { action, internalMutation, internalQuery, type DatabaseReader } from "./_generated/server";
import { authorizeSharedPipelineDeployJob } from "./model/connectorPermissions";
import { createDeployKey, teamOfToken } from "./model/convexManagementApi";
import { convexServer, jiveTeamApi, mintableDeployment, type ConvexServer } from "./model/convexServers";
import { convexTeamAccessToken } from "./model/deploymentVariables";
import { openPendingCredential } from "./model/gitHostConnectors";
import { optionalField } from "./model/optionalField";
import { organizationNamed } from "./model/organizationMembership";
import { livePipelineSession } from "./model/pipelineSessions";
import { REGISTRATIONS } from "./model/registrations";
import { enqueueOutboxEvent, syncCtxOf } from "./model/sessionSync";
import { CONVEX_SELF_MOUNT } from "./model/starterOrganization";

const refused = (reason: string) => ({ status: "refused" as const, reason });
const unavailable = (reason: string) => ({ status: "unavailable" as const, reason });
const resourceTypeRef = v.object({ provider: v.string(), resourceType: v.string() });
const sealedText = v.object({ sealed: v.string(), keyVersion: v.number() });
const encodeTokenExpiry = Schema.encodeSync(Schema.Struct({ tokenExpiresAt: Schema.OptionFromNullOr(Schema.Number) }));
const encodeExpiresAt = Schema.encodeSync(Schema.Struct({ expiresAt: Schema.OptionFromNullOr(Schema.Number) }));

/**
 * Verifies that a pipeline session's organization and repository are strictly the bound deploying repository of
 * `organizationName` (with matching verified GitHub owner identity). Refuses sibling repositories and wrong orgs.
 */
async function verifyBoundDeployingRepository(
  db: DatabaseReader,
  input: {
    readonly organizationName: string;
    readonly organizationId: Id<"organizations">;
    readonly codeRepositoryId: Id<"codeRepositories">;
  },
): Promise<
  | { readonly status: "allowed"; readonly organizationId: Id<"organizations">; readonly ownerLogin: string; readonly server: ConvexServer }
  | { readonly status: "unavailable"; readonly reason: string }
  | { readonly status: "refused"; readonly reason: string }
> {
  const maybeOrganization = await organizationNamed(db, input.organizationName);
  if (Option.isNone(maybeOrganization) || maybeOrganization.value._id !== input.organizationId) {
    return refused(`this deploy job is not authorized for organization ${input.organizationName}`);
  }
  const organization = maybeOrganization.value;
  const maybeServer = Option.fromUndefinedOr(organization.convexServer);
  if (Option.isNone(maybeServer)) {
    return unavailable(`the organization ${organization.name} has no Convex server yet`);
  }
  const maybeBoundId = Option.fromUndefinedOr(maybeServer.value.codeRepositoryId);
  if (Option.isNone(maybeBoundId) || maybeBoundId.value !== input.codeRepositoryId) {
    return refused(`only the bound deploying repository of ${organization.name} may perform organization handoff`);
  }
  const maybeRepository = Option.fromNullOr(await db.get(input.codeRepositoryId));
  if (Option.isNone(maybeRepository) || maybeRepository.value.organizationId !== organization._id) {
    return refused(`the deploying repository is not registered to ${organization.name}`);
  }
  const repository = maybeRepository.value;
  const ownerVerified = Option.match(Option.fromUndefinedOr(organization.githubOwner), {
    onSome: ({ id }) => id === repository.repositoryOwnerId,
    onNone: () =>
      REGISTRATIONS.some(
        (registration) =>
          registration.organizationName === organization.name &&
          registration.repositories.some(
            ({ repositoryId, repositoryOwnerId }) => repositoryId === repository.repositoryId && repositoryOwnerId === repository.repositoryOwnerId,
          ),
      ),
  });
  if (!ownerVerified) {
    return refused(`the deploying repository owner does not match ${organization.name}`);
  }
  return { status: "allowed", organizationId: organization._id, ownerLogin: repository.owner, server: maybeServer.value };
}

const claimedRow = v.object({
  accountId: v.id("accounts"),
  system: v.string(),
  mount: v.string(),
  packageName: v.string(),
  account: v.object({ id: v.string(), name: v.string() }),
  sealed: sealedText,
  tokenExpiresAt: v.union(v.number(), v.null()),
  refreshable: v.boolean(),
  reach: v.array(v.string()),
  resources: v.array(resourceTypeRef),
});

/** Atomically claims and deletes the organization's pending `git-host` connection row (single-use + TTL enforced). */
export const claimRow = internalMutation({
  args: {
    organizationName: v.string(),
    organizationId: v.id("organizations"),
    codeRepositoryId: v.id("codeRepositories"),
  },
  returns: v.union(v.object({ status: v.literal("claimed"), row: claimedRow }), v.object({ status: v.literal("refused"), reason: v.string() })),
  handler: async (ctx, input) => {
    const verified = await verifyBoundDeployingRepository(ctx.db, input);
    if (verified.status !== "allowed") return refused(verified.reason);
    const maybeOrganization = Option.fromNullOr(await ctx.db.get(verified.organizationId));
    if (Option.isNone(maybeOrganization)) return refused(`organization ${input.organizationName} does not exist`);

    const maybePending = Option.fromNullOr(
      await ctx.db
        .query("pendingGitHostConnections")
        .withIndex("by_organization", (q) => q.eq("organizationId", verified.organizationId))
        .first(),
    );
    if (Option.isNone(maybePending)) {
      const alreadyClaimed = Option.isSome(Option.fromUndefinedOr(maybeOrganization.value.pendingHandoffClaimedAt));
      return refused(
        alreadyClaimed
          ? `The pending git-host connection for ${input.organizationName} was already claimed.`
          : `No pending git-host connection is attached to ${input.organizationName}.`,
      );
    }
    const pending = maybePending.value;
    // Immediately delete whether expired or valid so no temporary credential ever persists after claim or expiry.
    await ctx.db.delete(pending._id);
    if (pending.expiresAt <= Date.now()) {
      return refused(`The pending git-host connection for ${input.organizationName} has expired.`);
    }
    await ctx.db.patch(verified.organizationId, { pendingHandoffClaimedAt: Date.now() });
    const reach = Option.getOrElse(Option.fromUndefinedOr(pending.reach), () => [verified.ownerLogin.toLowerCase()]);
    return {
      status: "claimed" as const,
      row: {
        accountId: pending.accountId,
        system: pending.system,
        mount: pending.mount,
        packageName: pending.packageName,
        account: pending.account,
        sealed: pending.sealed,
        ...encodeTokenExpiry({ tokenExpiresAt: Option.fromNullOr(pending.tokenExpiresAt) }),
        refreshable: pending.refreshable,
        reach,
        resources: pending.resources,
      },
    };
  },
});

/**
 * Handed off once to the organization's bound deploying repository during its first CI deploy.
 * Carries every `exportedConnection` metadata field (`jive-abstract-resource-provider`) alongside the opened
 * `credential` blob for `connectors:sealForImport` -> `connection:importSealed` / `connection:store` on the
 * organization's own Convex server (which holds its own `CONNECTION_KEY`).
 */
const handoffExportedConnection = v.object({
  organization: v.string(),
  system: v.string(),
  mount: v.string(),
  packageName: v.string(),
  credential: v.string(),
  expiresAt: v.union(v.number(), v.null()),
  refreshable: v.boolean(),
  account: v.object({ id: v.string(), name: v.string() }),
  reach: v.array(v.string()),
  resources: v.array(resourceTypeRef),
});

const claimResult = v.union(
  v.object({ status: v.literal("claimed"), connection: handoffExportedConnection }),
  v.object({ status: v.literal("refused"), reason: v.string() }),
);

/**
 * Single-use OIDC-authenticated claim endpoint for an organization's initial `git-host` connector handoff.
 * Accepts ONLY a live GitHub Actions OIDC pipeline session (`pipelineSessions:signIn`) from the organization's bound
 * deploying repository running Jive's shared pipeline on `main`. Immediately deletes the temporary sealed connection.
 */
export const claimPendingConnection = action({
  args: { sessionToken: v.string(), organization: v.string() },
  returns: claimResult,
  handler: async (ctx, { sessionToken, organization }): Promise<Infer<typeof claimResult>> => {
    const maybePipeline = Option.fromNullOr(await ctx.runQuery(internal.pipelineSessions.pipeline, { sessionToken }));
    if (Option.isNone(maybePipeline)) {
      return refused("claiming a pending connection requires a live GitHub Actions pipeline session");
    }
    const pipeline = maybePipeline.value;
    const allowed = await Effect.runPromise(Effect.result(authorizeSharedPipelineDeployJob(pipeline.job)));
    if (Result.isFailure(allowed)) return refused(allowed.failure.reason);

    const claimed = await ctx.runMutation(internal.organizationHandoff.claimRow, {
      organizationName: organization,
      organizationId: pipeline.organizationId,
      codeRepositoryId: pipeline.codeRepositoryId,
    });
    if (claimed.status === "refused") return claimed;

    const { row } = claimed;
    const maybeBlob = await openPendingCredential({
      sealed: row.sealed,
      accountId: row.accountId,
      system: row.system,
    });
    if (Option.isNone(maybeBlob)) {
      return refused("The pending git-host credential could not be opened on this server.");
    }
    return {
      status: "claimed",
      connection: {
        organization,
        system: row.system,
        mount: row.mount,
        packageName: row.packageName,
        credential: maybeBlob.value,
        ...encodeExpiresAt({ expiresAt: Option.fromNullOr(row.tokenExpiresAt) }),
        refreshable: row.refreshable,
        account: row.account,
        reach: row.reach,
        resources: row.resources,
      },
    };
  },
});

const verifiedSessionSyncSetup = v.union(
  v.object({
    status: v.literal("allowed"),
    organizationId: v.id("organizations"),
    organizationName: v.string(),
    creatorAccountId: v.optional(v.id("accounts")),
  }),
  v.object({ status: v.literal("refused"), reason: v.string() }),
);

/** Verifies the bound deploying repository and resolves the organization's creator/owner account id for session-sync setup. */
export const verifySessionSyncSetup = internalQuery({
  args: {
    organizationName: v.string(),
    organizationId: v.id("organizations"),
    codeRepositoryId: v.id("codeRepositories"),
  },
  returns: verifiedSessionSyncSetup,
  handler: async (ctx, input) => {
    const verified = await verifyBoundDeployingRepository(ctx.db, input);
    if (verified.status !== "allowed") return refused(verified.reason);
    const maybeOrganization = Option.fromNullOr(await ctx.db.get(verified.organizationId));
    if (Option.isNone(maybeOrganization)) return refused(`organization ${input.organizationName} does not exist`);
    const organization = maybeOrganization.value;
    let maybeCreator = Option.orElse(Option.fromUndefinedOr(organization.createdByAccountId), () => Option.fromUndefinedOr(organization.ownerAccountId));
    if (Option.isNone(maybeCreator)) {
      const maybeOwnerRow = Option.fromNullOr(
        await ctx.db
          .query("organizationMemberships")
          .withIndex("by_organization_and_role", (q) => q.eq("organizationId", organization._id).eq("role", "owner"))
          .first(),
      );
      maybeCreator = Option.map(maybeOwnerRow, ({ accountId }) => accountId);
    }
    return {
      status: "allowed" as const,
      organizationId: organization._id,
      organizationName: organization.name,
      ...optionalField("creatorAccountId", maybeCreator),
    };
  },
});

const sessionSyncSetupResult = v.union(
  v.object({
    status: v.literal("claimed"),
    organization: v.string(),
    syncSecret: v.string(),
    creatorAccountId: v.optional(v.id("accounts")),
  }),
  v.object({ status: v.literal("refused"), reason: v.string() }),
);

/**
 * Configures session push-sync for an organization during its bound deploying repository's CI deploy on `main`,
 * returning a freshly minted `syncSecret` and `creatorAccountId`. Initial snapshot delivery is deferred until
 * `markDeployed` runs after the organization server finishes deploying with `JIVE_SESSION_SYNC_SECRET`.
 */
export const claimSessionSyncSetup = action({
  args: { sessionToken: v.string(), organization: v.string() },
  returns: sessionSyncSetupResult,
  handler: async (ctx, { sessionToken, organization }): Promise<Infer<typeof sessionSyncSetupResult>> => {
    const maybePipeline = Option.fromNullOr(await ctx.runQuery(internal.pipelineSessions.pipeline, { sessionToken }));
    if (Option.isNone(maybePipeline)) {
      return refused("configuring session sync requires a live GitHub Actions pipeline session");
    }
    const pipeline = maybePipeline.value;
    const allowed = await Effect.runPromise(Effect.result(authorizeSharedPipelineDeployJob(pipeline.job)));
    if (Result.isFailure(allowed)) return refused(allowed.failure.reason);

    const verified = await ctx.runQuery(internal.organizationHandoff.verifySessionSyncSetup, {
      organizationName: organization,
      organizationId: pipeline.organizationId,
      codeRepositoryId: pipeline.codeRepositoryId,
    });
    if (verified.status === "refused") return verified;

    const { syncSecret } = await ctx.runAction(internal.sessionSync.configureOrganization, {
      organizationId: verified.organizationId,
      deferInitialSync: true,
    });
    return {
      status: "claimed",
      organization: verified.organizationName,
      syncSecret,
      ...optionalField("creatorAccountId", Option.fromUndefinedOr(verified.creatorAccountId)),
    };
  },
});

const selfConnectionArgs = { sessionToken: v.string(), organizationName: v.string() };
const selfConnectionUnavailable = v.object({ status: v.literal("unavailable"), reason: v.string() });
const selfConnectionRefused = v.object({ status: v.literal("refused"), reason: v.string() });

/** Read the live session, repository binding and deployment together, including when rechecking after network calls. */
export const convexSelfConnectionTarget = internalQuery({
  args: selfConnectionArgs,
  returns: v.union(
    v.object({ status: v.literal("allowed"), organizationId: v.id("organizations"), server: convexServer }),
    selfConnectionUnavailable,
    selfConnectionRefused,
  ),
  handler: async (ctx, { sessionToken, organizationName }) => {
    const maybePipeline = await livePipelineSession(ctx.db, sessionToken);
    if (Option.isNone(maybePipeline)) return refused("claiming a Convex connection requires a live GitHub Actions pipeline session");
    const pipeline = maybePipeline.value;
    const allowed = await Effect.runPromise(Effect.result(authorizeSharedPipelineDeployJob(pipeline.job)));
    if (Result.isFailure(allowed)) return refused(allowed.failure.reason);
    const verified = await verifyBoundDeployingRepository(ctx.db, {
      organizationName,
      organizationId: pipeline.organizationId,
      codeRepositoryId: pipeline.codeRepositoryId,
    });
    if (verified.status !== "allowed") return verified;
    return { status: verified.status, organizationId: verified.organizationId, server: verified.server };
  },
});

const deploymentKeyMethod = "deployment-key";
const selfConnectionResult = v.union(
  v.object({
    status: v.literal("claimed"),
    mount: v.literal(CONVEX_SELF_MOUNT),
    method: v.literal(deploymentKeyMethod),
    reach: v.array(v.string()),
    requested: v.array(resourceTypeRef),
    blob: v.string(),
  }),
  selfConnectionUnavailable,
  selfConnectionRefused,
);

/** The bound deploy job passes this credential to the organization's own Convex connector for sealing. */
export const claimConvexSelfConnection = action({
  args: selfConnectionArgs,
  returns: selfConnectionResult,
  handler: async (ctx, args): Promise<Infer<typeof selfConnectionResult>> => {
    const target = () => ctx.runQuery(internal.organizationHandoff.convexSelfConnectionTarget, args);
    const verified = await target();
    if (verified.status !== "allowed") return verified;
    const { organizationId, server } = verified;
    const { organizationName } = args;
    const claimed = ({ deployKey, deploymentName }: { deployKey: string; deploymentName: string }): Infer<typeof selfConnectionResult> => ({
      status: "claimed",
      mount: CONVEX_SELF_MOUNT,
      method: deploymentKeyMethod,
      reach: [organizationName],
      requested: [{ provider: "backend-host", resourceType: "server" }],
      blob: JSON.stringify({
        kind: deploymentKeyMethod,
        deployKey,
        serverName: organizationName,
        deploymentName,
        serverUrl: server.url,
        hosting: server.hosting,
      }),
    });
    const stillBound = async () => {
      const current = await target();
      return (
        current.status === "allowed" &&
        current.organizationId === organizationId &&
        current.server.url === server.url &&
        (server.hosting === "managed" ? current.server.hosting === "managed" && current.server.team === server.team : current.server.hosting === "selfHosted")
      );
    };
    const changed = refused("the organization deployment changed during the Convex connection claim");
    try {
      if (server.hosting === "selfHosted") {
        const maybeStored = Option.fromNullOr(await ctx.runAction(components.accountKeys.convexServer.credential, { organizationId }));
        if (Option.isNone(maybeStored)) return unavailable("the self-hosted Convex server has no saved admin key");
        if (!(await stillBound())) return changed;
        return claimed({ deployKey: maybeStored.value.credential, deploymentName: new URL(server.url).host });
      }
      if (Option.isNone(convexTeamAccessToken())) return unavailable("Jive has no Convex team access token");
      const mintable = await mintableDeployment({ organizationName, server });
      if (mintable.status === "refused") return mintable;
      const api = jiveTeamApi();
      // With an OAuth token Convex can return the caller's own token instead of a deployment-scoped key.
      if ((await teamOfToken(api)) !== server.team) return refused("the Convex team token does not belong to the recorded team");
      if (!(await stillBound())) return changed;
      const deployKey = await createDeployKey(api, {
        purpose: "selfConnection",
        deployment: mintable.deployment,
        name: `jive-${organizationName}-self-${Date.now()}`,
      });
      if (!(await stillBound())) return changed;
      return claimed({ deployKey, deploymentName: mintable.deployment.name });
    } catch {
      return unavailable("Jive could not obtain a credential for the organization's Convex server");
    }
  },
});

const markDeployedResult = v.union(
  v.object({
    status: v.literal("recorded"),
    organization: v.string(),
    awaitingFirstDeploy: v.literal(false),
    firstDeployedAt: v.number(),
  }),
  v.object({ status: v.literal("refused"), reason: v.string() }),
);

export const recordDeployed = internalMutation({
  args: {
    organizationName: v.string(),
    organizationId: v.id("organizations"),
    codeRepositoryId: v.id("codeRepositories"),
  },
  returns: markDeployedResult,
  handler: async (ctx, input) => {
    const verified = await verifyBoundDeployingRepository(ctx.db, input);
    if (verified.status !== "allowed") return refused(verified.reason);
    const maybeOrganization = Option.fromNullOr(await ctx.db.get(verified.organizationId));
    if (Option.isNone(maybeOrganization)) return refused(`organization ${input.organizationName} does not exist`);
    const wasAwaitingFirstDeploy = Option.contains(Option.fromUndefinedOr(maybeOrganization.value.awaitingFirstDeploy), true);
    const firstDeployedAt = Option.getOrElse(Option.fromUndefinedOr(maybeOrganization.value.firstDeployedAt), () => Date.now());
    await ctx.db.patch(verified.organizationId, {
      awaitingFirstDeploy: false,
      firstDeployedAt,
    });
    if (wasAwaitingFirstDeploy) {
      await enqueueOutboxEvent(syncCtxOf(ctx), verified.organizationId, { kind: "snapshot" });
    } else {
      const maybeSyncState = Option.fromNullOr(
        await ctx.db
          .query("orgSessionSyncState")
          .withIndex("by_organization", (q) => q.eq("organizationId", verified.organizationId))
          .unique(),
      );
      if (Option.isSome(maybeSyncState) && maybeSyncState.value.lastConfirmedSeq === 0) {
        const maybePending = Option.fromNullOr(
          await ctx.db
            .query("orgSessionSyncOutbox")
            .withIndex("by_organization_and_seq", (q) => q.eq("organizationId", verified.organizationId))
            .first(),
        );
        if (Option.isNone(maybePending)) {
          await enqueueOutboxEvent(syncCtxOf(ctx), verified.organizationId, { kind: "snapshot" });
        }
      }
    }
    return {
      status: "recorded" as const,
      organization: maybeOrganization.value.name,
      awaitingFirstDeploy: false as const,
      firstDeployedAt,
    };
  },
});

/**
 * Marks an organization as deployed (`awaitingFirstDeploy: false`) once its bound deploying repository's CI deploy
 * finishes. Authenticated ONLY by that repository's shared-pipeline `main` OIDC pipeline session. Idempotent.
 */
export const markDeployed = action({
  args: { sessionToken: v.string(), organization: v.string() },
  returns: markDeployedResult,
  handler: async (ctx, { sessionToken, organization }): Promise<Infer<typeof markDeployedResult>> => {
    const maybePipeline = Option.fromNullOr(await ctx.runQuery(internal.pipelineSessions.pipeline, { sessionToken }));
    if (Option.isNone(maybePipeline)) {
      return refused("marking an organization deployed requires a live GitHub Actions pipeline session");
    }
    const pipeline = maybePipeline.value;
    const allowed = await Effect.runPromise(Effect.result(authorizeSharedPipelineDeployJob(pipeline.job)));
    if (Result.isFailure(allowed)) return refused(allowed.failure.reason);

    return await ctx.runMutation(internal.organizationHandoff.recordDeployed, {
      organizationName: organization,
      organizationId: pipeline.organizationId,
      codeRepositoryId: pipeline.codeRepositoryId,
    });
  },
});
