import { v, type Infer } from "convex/values";
import { Effect, Option, Result, Schema } from "effect";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { action, internalMutation, internalQuery, type DatabaseReader } from "./_generated/server";
import { authorizeSharedPipelineDeployJob } from "./model/connectorPermissions";
import { openPendingCredential } from "./model/gitHostConnectors";
import { optionalField } from "./model/optionalField";
import { organizationNamed } from "./model/organizationMembership";
import { REGISTRATIONS } from "./model/registrations";
import { enqueueOutboxEvent, syncCtxOf } from "./model/sessionSync";

const refused = (reason: string) => ({ status: "refused" as const, reason });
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
  | { readonly status: "allowed"; readonly organizationId: Id<"organizations">; readonly ownerLogin: string }
  | { readonly status: "refused"; readonly reason: string }
> {
  const maybeOrganization = await organizationNamed(db, input.organizationName);
  if (Option.isNone(maybeOrganization) || maybeOrganization.value._id !== input.organizationId) {
    return refused(`this deploy job is not authorized for organization ${input.organizationName}`);
  }
  const organization = maybeOrganization.value;
  const maybeServer = Option.fromUndefinedOr(organization.convexServer);
  if (Option.isNone(maybeServer)) {
    return refused(`the organization ${organization.name} has no Convex server yet`);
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
  return { status: "allowed", organizationId: organization._id, ownerLogin: repository.owner };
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
    if (verified.status === "refused") return verified;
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
    if (verified.status === "refused") return verified;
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
    if (verified.status === "refused") return verified;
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
