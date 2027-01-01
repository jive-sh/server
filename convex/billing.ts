import { ConvexError, v, type Infer } from "convex/values";
import { Effect, Option, Result, Schema } from "effect";
import { components, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { action, internalAction, internalMutation, internalQuery, query, type DatabaseReader } from "./_generated/server";
import { billingStatus, managedCreation, managedCreationOf, managedOrganizationsNeedBilling } from "./model/billing";
import { BILLING_TIERS, billingTierById, effectiveBillingTier } from "./model/billingTiers";
import { billingTier, organizationBillingSummary, storedUsageLimitsSync } from "./model/billingTierValidators";
import { usageReader } from "./model/convexDeploymentUsage";
import { managedServerOf } from "./model/convexServers";
import { syncDeploymentUsageLimits } from "./model/convexUsageLimits";
import { documentOf } from "./model/documents";
import { memberOf } from "./model/memberOrganization";
import { optionalField } from "./model/optionalField";
import { organizationNamed } from "./model/organizationMembership";
import { signedInAccount } from "./model/organizationOwner";
import { isTargetOf, utcMonth } from "./model/organizationSnapshot";
import { usernameOf } from "./model/usernames";
import { signBillingAccessToken } from "./model/billingAccessToken";
import { BILLING_ORGANIZATION, publishedKeysOf, readBillingStatusToken, siteUrlOf, verifyBillingStatusToken } from "./model/billingStatusToken";
import { deploymentKey } from "./model/sealing";
import { exactEndOf, liveSession, notSignedIn } from "./model/sessions";
import { snapshotOf } from "./organizationSnapshots";
import { storageOf } from "./organizationStorage";
import { withStorage } from "./model/organizationBilling";

/**
 * Billing details before a managed organization (`model/billing.ts`), per-organization usage-limit tiers
 * (`model/billingTiers.ts`), and direct Convex Deployment Usage Limits synchronization (`model/convexUsageLimits.ts`).
 */

const billingUnavailable = () => new ConvexError("Billing details aren't available yet.");
const PAGE_SIZE = 64;
const encodeCursor = Schema.encodeSync(Schema.Struct({ cursor: Schema.OptionFromNullOr(Schema.String) }));

/** Jive's billing organization's server; none before it has one. */
const billingOrganizationServer = async (db: DatabaseReader) =>
  Option.flatMapNullishOr(await organizationNamed(db, BILLING_ORGANIZATION), (organization) => organization.convexServer);

/**
 * What the signed-in account sees of billing: whether managed organizations need billing details, whether it may create
 * one now, its billing status as Jive's billing organization last reported it (absent until it reports one), and, while
 * billing details are required, the address of that organization's server, where the app saves and shows its card.
 */
export const mine = query({
  args: { sessionToken: v.string() },
  returns: v.object({ required: v.boolean(), managed: managedCreation, status: v.optional(billingStatus), server: v.optional(v.string()) }),
  handler: async (ctx, { sessionToken }) => {
    const account = Option.getOrThrowWith(await signedInAccount(ctx.db, sessionToken), notSignedIn);
    const required = await managedOrganizationsNeedBilling(ctx.db);
    const maybeServer = required ? await billingOrganizationServer(ctx.db) : Option.none();
    return {
      required,
      managed: await managedCreationOf(ctx.db, account),
      ...optionalField(
        "status",
        Option.map(Option.fromUndefinedOr(account.billing), ({ status }) => status),
      ),
      ...optionalField(
        "server",
        Option.map(maybeServer, ({ url }) => url),
      ),
    };
  },
});

/**
 * Who pays for an organization's server, for its members: `none` when it isn't managed, `jive` when Jive pays (a platform
 * admin created it, or it predates billing), or the paying account's username and whether it is the caller's.
 */
export const payer = query({
  args: { sessionToken: v.string(), name: v.string() },
  returns: v.union(
    v.object({ kind: v.literal("none") }),
    v.object({ kind: v.literal("jive") }),
    v.object({ kind: v.literal("account"), username: v.string(), you: v.boolean() }),
  ),
  handler: async (ctx, { sessionToken, name }) => {
    const { account, organization } = await memberOf(ctx.db, { maybeSession: await liveSession(ctx.db, sessionToken), name });
    if (Option.isNone(managedServerOf(Option.fromUndefinedOr(organization.convexServer)))) return { kind: "none" as const };
    return Option.match(await documentOf(ctx.db, Option.fromUndefinedOr(organization.paidByAccountId)), {
      onNone: () => ({ kind: "jive" as const }),
      onSome: (paying) => ({ kind: "account" as const, username: usernameOf(paying), you: paying._id === account._id }),
    });
  },
});

/**
 * An organization's billing summary for its members: hosting kind, active tier, every server-configured tier with its
 * monthly per-deployment limits, Convex usage-limits sync state, and (for owners) current billing-period usage against
 * the active tier's limits alongside Convex's price lines.
 */
export const organization = query({
  args: { sessionToken: v.string(), name: v.string() },
  returns: organizationBillingSummary,
  handler: async (ctx, { sessionToken, name }) => {
    const { organization: org, role } = await memberOf(ctx.db, { maybeSession: await liveSession(ctx.db, sessionToken), name });
    const maybeServer = Option.fromUndefinedOr(org.convexServer);
    if (Option.isNone(maybeServer)) return { hosting: "none" as const };
    if (maybeServer.value.hosting !== "managed") return { hosting: "selfHosted" as const };

    const server = maybeServer.value;
    const tier = effectiveBillingTier({ name: org.name, maybeBillingTier: Option.fromUndefinedOr(org.billingTier) });
    const activeTier = billingTierById(tier);
    const tiers = BILLING_TIERS.map((definition) => ({
      ...definition,
      limits: definition.limits.map((limit) => ({ ...limit })),
    }));

    const maybeSync = Option.filter(Option.fromUndefinedOr(org.usageLimitsSync), (sync) => sync.tier === tier && sync.deploymentUrl === server.url);
    const limitsSync = Option.match(maybeSync, {
      onNone: () => ({ status: "pending" as const }),
      onSome: (sync) =>
        sync.status === "synced"
          ? { status: "synced" as const, syncedAt: sync.syncedAt }
          : { status: "failed" as const, attemptedAt: sync.attemptedAt, reason: sync.reason },
    });

    if (role !== "owner") {
      return { hosting: "managed" as const, tier, tiers, limitsSync, usage: { status: "ownersOnly" as const } };
    }

    const maybeReader = usageReader();
    const isInTeam = Option.exists(maybeReader, ({ team }) => team === server.team);
    if (!isInTeam) {
      return { hosting: "managed" as const, tier, tiers, limitsSync, usage: { status: "unavailable" as const } };
    }

    const maybeRead = Option.flatMapNullishOr(await snapshotOf(ctx.db, org._id), (snapshot) => snapshot.billing);
    const maybeMatching = Option.filter(maybeRead, ({ target }) => isTargetOf(maybeServer, target));
    if (Option.isNone(maybeMatching)) {
      return { hosting: "managed" as const, tier, tiers, limitsSync, usage: { status: "loading" as const } };
    }

    const { month, sampledAt, value } = maybeMatching.value;
    if (month !== utcMonth(Date.now()) || value.status === "unavailable") {
      return { hosting: "managed" as const, tier, tiers, limitsSync, usage: { status: "unavailable" as const } };
    }
    const billed = withStorage(value, { maybeStorage: await storageOf(ctx.db, { organizationId: org._id, maybeServer }), now: Date.now() });

    const usedByLabel = new Map<string, number>();
    for (const line of billed.lines) {
      const maybeValue = Option.fromUndefinedOr(line.value);
      if (Option.isSome(maybeValue)) usedByLabel.set(line.label, maybeValue.value);
    }

    const metrics = activeTier.limits.map((tierLimit) => ({
      key: tierLimit.key,
      label: tierLimit.label,
      unit: tierLimit.unit,
      ...optionalField("used", Option.fromUndefinedOr(usedByLabel.get(tierLimit.label))),
      warning: tierLimit.warning,
      limit: tierLimit.disable,
    }));

    return {
      hosting: "managed" as const,
      tier,
      tiers,
      limitsSync,
      usage: {
        status: "measured" as const,
        complete: billed.complete,
        monthEndsAt: billed.monthEndsAt,
        sampledAt,
        metrics,
        lines: billed.lines,
        ...optionalField("projectedCost", Option.fromUndefinedOr(billed.projectedCost)),
        prices: billed.prices,
      },
    };
  },
});

const organizationLimitsTargetAnswer = v.union(
  v.null(),
  v.object({
    organizationId: v.id("organizations"),
    name: v.string(),
    tier: billingTier,
    deploymentUrl: v.string(),
    team: v.number(),
  }),
);

/** Reads one managed organization's tier and deployment binding for Convex usage-limit syncing. */
export const organizationLimitsTarget = internalQuery({
  args: { organizationId: v.id("organizations") },
  returns: organizationLimitsTargetAnswer,
  handler: async (ctx, { organizationId }) => {
    const maybeOrg = Option.fromNullOr(await ctx.db.get(organizationId));
    if (Option.isNone(maybeOrg)) return;
    const org = maybeOrg.value;
    const maybeServer = managedServerOf(Option.fromUndefinedOr(org.convexServer));
    if (Option.isNone(maybeServer)) return;
    const tier = effectiveBillingTier({ name: org.name, maybeBillingTier: Option.fromUndefinedOr(org.billingTier) });
    return {
      organizationId: org._id,
      name: org.name,
      tier,
      deploymentUrl: maybeServer.value.url,
      team: maybeServer.value.team,
    };
  },
});

/**
 * Records a Convex usage-limits sync outcome when the organization still has the same tier and managed deployment. A sync
 * that confirms limits already recorded as synced for that tier and deployment writes nothing, so the hourly retry
 * (`convex/crons.ts`) doesn't rewrite every organization, and rerun every query reading it, each hour; `syncedAt` stays
 * when they were first applied.
 */
export const recordUsageLimitsSync = internalMutation({
  args: {
    organizationId: v.id("organizations"),
    tier: billingTier,
    sync: storedUsageLimitsSync,
  },
  returns: v.null(),
  handler: async (ctx, { organizationId, tier, sync }) => {
    const maybeOrg = Option.fromNullOr(await ctx.db.get(organizationId));
    if (Option.isNone(maybeOrg)) return;
    const org = maybeOrg.value;
    const maybeServer = managedServerOf(Option.fromUndefinedOr(org.convexServer));
    if (Option.isNone(maybeServer) || maybeServer.value.url !== sync.deploymentUrl) return;
    const currentTier = effectiveBillingTier({ name: org.name, maybeBillingTier: Option.fromUndefinedOr(org.billingTier) });
    if (currentTier !== tier) return;
    const isRecordedAsSynced = Option.exists(
      Option.fromUndefinedOr(org.usageLimitsSync),
      (stored) => stored.status === "synced" && stored.tier === sync.tier && stored.deploymentUrl === sync.deploymentUrl,
    );
    if (sync.status === "synced" && Option.isSome(Option.fromUndefinedOr(org.billingTier)) && isRecordedAsSynced) return;
    await ctx.db.patch(org._id, {
      ...(Option.isNone(Option.fromUndefinedOr(org.billingTier)) ? { billingTier: tier } : {}),
      usageLimitsSync: sync,
    });
  },
});

/** Sets an organization's billing tier at the server level and schedules Convex usage-limit synchronization. */
export const setOrganizationTier = internalMutation({
  args: { organizationName: v.string(), tier: billingTier },
  returns: v.object({ organizationId: v.id("organizations"), tier: billingTier, syncScheduled: v.boolean() }),
  handler: async (ctx, { organizationName, tier }) => {
    const org = Option.getOrThrowWith(
      await organizationNamed(ctx.db, organizationName),
      () => new ConvexError(`No organization named "${organizationName}" exists.`),
    );
    await ctx.db.patch(org._id, { billingTier: tier });
    const isManaged = Option.isSome(managedServerOf(Option.fromUndefinedOr(org.convexServer)));
    if (isManaged) {
      await ctx.scheduler.runAfter(0, internal.billing.syncOrganizationLimits, { organizationId: org._id });
    }
    return { organizationId: org._id, tier, syncScheduled: isManaged };
  },
});

const syncOrganizationLimitsResult = v.union(
  v.object({
    status: v.literal("synced"),
    tier: billingTier,
    created: v.number(),
    updated: v.number(),
    deleted: v.number(),
    unchanged: v.number(),
  }),
  v.object({ status: v.literal("skipped"), reason: v.string() }),
  v.object({ status: v.literal("failed"), tier: billingTier, reason: v.string() }),
);

/** Idempotently applies an organization's active billing tier limits directly to its managed Convex deployment. */
export const syncOrganizationLimits = internalAction({
  args: { organizationId: v.id("organizations") },
  returns: syncOrganizationLimitsResult,
  handler: async (ctx, { organizationId }): Promise<Infer<typeof syncOrganizationLimitsResult>> => {
    const maybeReader = usageReader();
    if (Option.isNone(maybeReader)) return { status: "skipped", reason: "Convex team credentials are not configured on this server." };
    const { team, token } = maybeReader.value;
    const maybeTarget = Option.fromNullOr(await ctx.runQuery(internal.billing.organizationLimitsTarget, { organizationId }));
    if (Option.isNone(maybeTarget)) return { status: "skipped", reason: "Organization has no managed Convex server." };
    const target = maybeTarget.value;
    if (target.team !== team) return { status: "skipped", reason: "Organization deployment belongs to another Convex team." };

    const tierDefinition = billingTierById(target.tier);
    const outcome = await Effect.runPromise(
      Effect.result(
        Effect.gen(function* () {
          return yield* syncDeploymentUsageLimits({
            deploymentUrl: target.deploymentUrl,
            token,
            tier: tierDefinition,
          });
        }),
      ),
    );

    const now = Date.now();
    if (Result.isSuccess(outcome)) {
      const { created, updated, deleted, unchanged } = outcome.success;
      await ctx.runMutation(internal.billing.recordUsageLimitsSync, {
        organizationId,
        tier: target.tier,
        sync: { status: "synced", tier: target.tier, deploymentUrl: target.deploymentUrl, syncedAt: now },
      });
      return { status: "synced", tier: target.tier, created, updated, deleted, unchanged };
    }

    const reason = outcome.failure.message;
    await Effect.runPromise(Effect.logError(`Failed to sync usage limits for organization "${target.name}" (${target.tier}): ${reason}`));
    await ctx.runMutation(internal.billing.recordUsageLimitsSync, {
      organizationId,
      tier: target.tier,
      sync: { status: "failed", tier: target.tier, deploymentUrl: target.deploymentUrl, attemptedAt: now, reason },
    });
    return { status: "failed", tier: target.tier, reason };
  },
});

const managedOrganizationPage = v.object({
  organizationIds: v.array(v.id("organizations")),
  cursor: v.union(v.string(), v.null()),
});

/** Paginated list of managed organization IDs in `team` (indexed on `by_hosting_and_team`, zero unbounded scans). */
export const managedOrganizationsPage = internalQuery({
  args: { team: v.number(), cursor: v.union(v.string(), v.null()) },
  returns: managedOrganizationPage,
  handler: async (ctx, args) => {
    const { team, ...start } = args;
    const page = await ctx.db
      .query("organizations")
      .withIndex("by_hosting_and_team", (q) => q.eq("convexServer.hosting", "managed").eq("convexServer.team", team))
      .paginate({ ...start, numItems: PAGE_SIZE });
    const organizationIds: Array<Id<"organizations">> = [];
    for (const org of page.page) {
      if (Option.exists(managedServerOf(Option.fromUndefinedOr(org.convexServer)), (server) => server.team === team)) {
        organizationIds.push(org._id);
      }
    }
    return { organizationIds, ...encodeCursor({ cursor: page.isDone ? Option.none() : Option.some(page.continueCursor) }) };
  },
});

/**
 * Idempotently syncs Convex usage limits for every managed organization in Jive's Convex team. Runs after every deploy
 * (`afterDeploy:run`) and every hour (`convex/crons.ts`), which applies a limit Convex refused or lost without a deploy.
 * An organization whose sync throws counts as failed and the rest are still synced.
 */
export const syncAllOrganizationLimits = internalAction({
  args: {},
  returns: v.object({ synced: v.number(), failed: v.number(), skipped: v.boolean() }),
  handler: async (ctx): Promise<{ synced: number; failed: number; skipped: boolean }> => {
    const maybeReader = usageReader();
    if (Option.isNone(maybeReader)) return { synced: 0, failed: 0, skipped: true };
    const { team } = maybeReader.value;
    let synced = 0;
    let failed = 0;
    let maybeCursor: Option.Option<string> = Option.none();
    do {
      const page: Infer<typeof managedOrganizationPage> = await ctx.runQuery(internal.billing.managedOrganizationsPage, {
        team,
        ...encodeCursor({ cursor: maybeCursor }),
      });
      for (const organizationId of page.organizationIds) {
        const syncOne = (): Promise<Infer<typeof syncOrganizationLimitsResult>> => ctx.runAction(internal.billing.syncOrganizationLimits, { organizationId });
        const outcome = await Effect.runPromise(Effect.result(Effect.tryPromise(syncOne)));
        if (Result.isFailure(outcome)) {
          await Effect.runPromise(Effect.logError(`Failed to sync usage limits for organization ${organizationId}: ${String(outcome.failure.cause)}`));
          failed += 1;
          continue;
        }
        if (outcome.success.status === "synced") synced += 1;
        else if (outcome.success.status === "failed") failed += 1;
      }
      maybeCursor = Option.fromNullOr(page.cursor);
    } while (Option.isSome(maybeCursor));
    return { synced, failed, skipped: false };
  },
});

/** Jive's billing organization's server: its Convex address the app calls, and its site, where it publishes its key. */
export const billingServer = internalQuery({
  args: {},
  returns: v.union(v.null(), v.object({ url: v.string(), siteUrl: v.string() })),
  handler: async (ctx) => {
    const maybeUrl = Option.map(managedServerOf(await billingOrganizationServer(ctx.db)), ({ url }) => url);
    return Option.match(Option.all({ url: maybeUrl, siteUrl: Option.flatMap(maybeUrl, siteUrlOf) }), { onNone: () => {}, onSome: (server) => server });
  },
});

const accessTokenAuthorityAnswer = v.object({ account: v.id("accounts"), sessionExpiresAt: v.number(), required: v.boolean() });

export const accessTokenAuthority = internalQuery({
  args: { sessionToken: v.string() },
  returns: accessTokenAuthorityAnswer,
  handler: async (ctx, { sessionToken }) => {
    const session = Option.getOrThrowWith(await liveSession(ctx.db, sessionToken), notSignedIn);
    return { account: session.accountId, sessionExpiresAt: await exactEndOf(ctx.db, session), required: await managedOrganizationsNeedBilling(ctx.db) };
  },
});

/**
 * A token for Jive's billing organization's server (`model/billingAccessToken.ts`), for any signed-in account, with that
 * server's address. It lasts ten minutes or until the session ends, if sooner. Refused while billing details aren't
 * required, so nothing reaches that server before the requirement is on.
 */
export const accessToken = action({
  args: { sessionToken: v.string() },
  returns: v.object({ token: v.string(), expiresAt: v.number(), server: v.string() }),
  handler: async (ctx, { sessionToken }): Promise<{ token: string; expiresAt: number; server: string }> => {
    const authority: Infer<typeof accessTokenAuthorityAnswer> = await ctx.runQuery(internal.billing.accessTokenAuthority, { sessionToken });
    if (!authority.required) throw billingUnavailable();
    const server = Option.getOrThrowWith(Option.fromNullOr(await ctx.runQuery(internal.billing.billingServer, {})), billingUnavailable);
    const signed = await Effect.runPromise(
      Effect.result(
        Effect.gen(function* () {
          const signingKey = yield* Effect.tryPromise(() => ctx.runAction(components.accountKeys.accessTokenSigningKey.ensure, {}));
          const sealingKey = yield* deploymentKey();
          const token = yield* signBillingAccessToken({ ...authority, signingKey, sealingKey, organization: BILLING_ORGANIZATION, now: Date.now() });
          return { token, signingKey };
        }),
      ),
    );
    if (Result.isFailure(signed)) throw billingUnavailable();
    const { token, signingKey } = signed.success;
    // Refuse if the session ended or the key changed during signing.
    const latest: Infer<typeof accessTokenAuthorityAnswer> = await ctx.runQuery(internal.billing.accessTokenAuthority, { sessionToken });
    const maybeLatestKey = Option.fromNullOr(await ctx.runQuery(components.accountKeys.accessTokenSigningKey.active, {}));
    const isSameKey = Option.exists(maybeLatestKey, ({ keyId, sealed }) => keyId === signingKey.keyId && sealed === signingKey.sealed);
    if (latest.account !== authority.account || !latest.required || token.expiresAt > latest.sessionExpiresAt || !isSameKey) throw billingUnavailable();
    return { ...token, server: server.url };
  },
});

/**
 * A billing status report from `POST /billing-status`: recorded when it checks against the key Jive's billing
 * organization's server publishes (`model/billingStatusToken.ts`), refused otherwise.
 */
export const receiveStatus = internalAction({
  args: { token: v.string() },
  returns: v.union(v.literal("recorded"), v.literal("stale"), v.literal("refused")),
  handler: async (ctx, { token }): Promise<"recorded" | "stale" | "refused"> => {
    const maybeServer = Option.fromNullOr(await ctx.runQuery(internal.billing.billingServer, {}));
    if (Option.isNone(maybeServer)) return "refused";
    const { siteUrl } = maybeServer.value;
    const checked = await Effect.runPromise(
      Effect.result(
        Effect.gen(function* () {
          const plausible = yield* readBillingStatusToken({ token, issuer: siteUrl, now: Date.now() });
          return yield* verifyBillingStatusToken({ token: plausible, jwks: yield* publishedKeysOf(siteUrl) });
        }),
      ),
    );
    if (Result.isFailure(checked)) return "refused";
    return await ctx.runMutation(internal.billing.recordStatus, checked.success);
  },
});

/** Records an account's billing status, unless a change the provider recorded later is already recorded. */
export const recordStatus = internalMutation({
  args: { account: v.string(), status: billingStatus, changedAt: v.number() },
  returns: v.union(v.literal("recorded"), v.literal("stale"), v.literal("refused")),
  handler: async (ctx, { account, status, changedAt }) => {
    const maybeAccount = await documentOf(ctx.db, Option.fromNullOr(ctx.db.normalizeId("accounts", account)));
    if (Option.isNone(maybeAccount)) return "refused" as const;
    // Two changes the provider recorded at the same moment can't be ordered, so the first one recorded stands.
    const isStale = Option.exists(
      Option.fromUndefinedOr(maybeAccount.value.billing),
      (recorded) => recorded.changedAt > changedAt || (recorded.changedAt === changedAt && recorded.status !== status),
    );
    if (isStale) return "stale" as const;
    await ctx.db.patch(maybeAccount.value._id, { billing: { status, changedAt } });
    return "recorded" as const;
  },
});

/** Turns the requirement for billing details before a managed organization on or off. Run by a deployment admin. */
export const setManagedOrganizationsNeedBilling = internalMutation({
  args: { required: v.boolean() },
  returns: v.null(),
  handler: async (ctx, { required }) => {
    const maybeSettings = Option.fromNullOr(await ctx.db.query("platformSettings").withIndex("by_creation_time").first());
    if (Option.isNone(maybeSettings)) await ctx.db.insert("platformSettings", { managedOrganizationsNeedBilling: required });
    else await ctx.db.patch(maybeSettings.value._id, { managedOrganizationsNeedBilling: required });
  },
});
