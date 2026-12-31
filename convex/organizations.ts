import { ConvexError, v, type Infer } from "convex/values";
import { Array as Arr, Option, Result, Schema, Struct, pipe } from "effect";
import { components, internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import { action, internalAction, internalMutation, internalQuery, mutation, query, type ActionCtx, type DatabaseReader } from "./_generated/server";
import { snapshotOf } from "./organizationSnapshots";
import { storageOf } from "./organizationStorage";
import {
  CONVEX_DEPLOYMENT_IMPLEMENTATION,
  convexServer,
  convexServerChoice,
  managedServerOf,
  ORGANIZATION_NAME,
  publicConvexServer,
  publicConvexServerOf,
  type ConvexServer,
} from "./model/convexServers";
import { currentMonthUsage, readCurrentMonthUsage, usageReader } from "./model/convexDeploymentUsage";
import { deployTargetOf } from "./model/deployTarget";
import { documentOf, everyDocument } from "./model/documents";
import { memberOf } from "./model/memberOrganization";
import { optionalField } from "./model/optionalField";
import { billingOf, measuredBilling, withStorage } from "./model/organizationBilling";
import {
  organizationConnector,
  organizationConnectorGroups,
  readConnectorGroups,
  readConnectors,
  readWorkflowConnections,
  readWorkflowResourceConnections,
} from "./model/organizationConnectors";
import { isTargetOf, utcMonth } from "./model/organizationSnapshot";
import { effectiveBillingTier } from "./model/billingTiers";
import { maySeedAdopt, NOT_THE_OWNER, organizationsOwnedBy, signedInAccount } from "./model/organizationOwner";
import { platformAdmins } from "./model/platformRole";
import { isPlatformAdmin, refusalOfManagedCreation, reservationOf } from "./model/billing";
import {
  bindDeployingRepository,
  deployingRepository,
  deployingRepositoryConflict,
  repositoryMatchesDeploying,
  validateDeployingRepository,
} from "./model/codeRepositories";
import {
  accessTokenOfBlob,
  commitStarterOrganizationToGitHub,
  gitHostConnectorFor,
  openPendingCredential,
  preflightGitHubRepository,
} from "./model/gitHostConnectors";
import { isRegisteredName } from "./model/registrations";
import { extendedSession, liveSession, notSignedIn } from "./model/sessions";
import { initializeOwnerMembership, isOwnerOf, membershipIn, NOT_A_MEMBER, organizationNamed, organizationsForMember } from "./model/organizationMembership";
import { convexSiteHostOf, convexSiteUrlOf, generateOrganizationUuid, orgDomainOf, parseOrganizationUuid } from "./model/organizationDomain";
import { orgDnsConfig, resolveOrgDnsTarget, upsertOrgDnsCname } from "./model/orgDns";
import { workflowCatalog as workflowCatalogAnswer, type PublishedWorkflowMetadata } from "./model/workflowCatalog";

/**
 * The organizations this account belongs to, from explicit membership rows: each
 * organization's name, the code repositories registered to it, and its Convex server (`model/convexServers.ts`) once
 * it has one. Organizations come from `create`, from `model/registrations.ts`, which is public in this repository, or
 * from a deployment admin's `seed:*` run.
 */

export const list = query({
  args: { sessionToken: v.string() },
  returns: v.array(
    v.object({
      name: v.string(),
      uuid: v.optional(v.string()),
      domain: v.optional(v.string()),
      codeRepositories: v.array(v.object({ owner: v.string(), name: v.string() })),
      convexServer: v.optional(publicConvexServer),
      awaitingFirstDeploy: v.boolean(),
      deployingRepository: v.optional(v.object({ owner: v.string(), name: v.string() })),
    }),
  ),
  handler: async (ctx, { sessionToken }) => {
    const { accountId } = Option.getOrThrowWith(await liveSession(ctx.db, sessionToken), notSignedIn);
    const organizations = await organizationsForMember(ctx.db, accountId);
    return await Promise.all(
      organizations.map(async (organization) => {
        const repositories = await everyDocument(
          ctx.db.query("codeRepositories").withIndex("by_organization", (q) => q.eq("organizationId", organization._id)),
          `code repositories in ${organization.name}`,
        );
        const maybeBoundId = Option.flatMapNullishOr(Option.fromUndefinedOr(organization.convexServer), (server) => server.codeRepositoryId);
        const maybeBoundRepo = Option.flatMap(maybeBoundId, (boundId) =>
          Option.map(
            Arr.findFirst(repositories, ({ _id }) => _id === boundId),
            ({ owner, name }) => ({ owner, name }),
          ),
        );
        const maybeUuid = Option.fromUndefinedOr(organization.uuid);
        return {
          name: organization.name,
          ...optionalField("uuid", maybeUuid),
          ...optionalField("domain", Option.map(maybeUuid, orgDomainOf)),
          codeRepositories: repositories.map(({ owner, name }) => ({ owner, name })),
          ...optionalField("convexServer", Option.map(Option.fromUndefinedOr(organization.convexServer), publicConvexServerOf)),
          awaitingFirstDeploy: Option.contains(Option.fromUndefinedOr(organization.awaitingFirstDeploy), true),
          ...optionalField("deployingRepository", maybeBoundRepo),
        };
      }),
    );
  },
});

const nameTaken = (name: string) => new ConvexError(`An organization named ${name} already exists.`);

/**
 * Validates organization creation inputs, repository conflicts, and optional pending `git-host` connection ownership
 * before any external GitHub or Convex Management API call runs.
 */
export const preflightCreate = internalQuery({
  args: {
    sessionToken: v.string(),
    name: v.string(),
    hosting: v.union(v.literal("managed"), v.literal("selfHosted")),
    repository: deployingRepository,
    pendingConnectionId: v.optional(v.id("pendingGitHostConnections")),
  },
  returns: v.object({
    accountId: v.id("accounts"),
    existingOrganizationId: v.optional(v.id("organizations")),
  }),
  handler: async (ctx, { sessionToken, name, hosting, repository, ...asked }) => {
    const account = Option.getOrThrowWith(await signedInAccount(ctx.db, sessionToken), notSignedIn);
    const maybeRefusal = hosting === "managed" ? await refusalOfManagedCreation(ctx.db, { account, name }) : Option.none();
    if (Option.isSome(maybeRefusal)) throw new ConvexError(maybeRefusal.value);
    if (!ORGANIZATION_NAME.test(name)) throw new ConvexError("An organization name is 3 to 64 lowercase letters, digits and inner hyphens.");
    if (isRegisteredName(name)) throw nameTaken(name);
    const maybeInvalid = validateDeployingRepository(repository);
    if (Option.isSome(maybeInvalid)) throw new ConvexError(maybeInvalid.value);

    const maybeReservation = await reservationOf(ctx.db, name);
    if (Option.exists(maybeReservation, ({ accountId }) => hosting !== "managed" || accountId !== account._id)) {
      throw new ConvexError(
        hosting === "managed" ? "This account may not create this organization." : "The organization name is reserved for managed creation.",
      );
    }

    const maybeExisting = await organizationNamed(ctx.db, name);
    let maybeExistingOrgId = Option.none<Doc<"organizations">["_id"]>();
    if (Option.isSome(maybeExisting)) {
      const existing = maybeExisting.value;
      const owned = await organizationsOwnedBy(ctx.db, account._id);
      const isOwnManagedRetry =
        hosting === "managed" &&
        Option.isSome(maybeReservation) &&
        Option.contains(Option.fromUndefinedOr(existing.createdByAccountId), account._id) &&
        owned.some(({ _id }) => _id === existing._id) &&
        Option.isSome(managedServerOf(Option.fromUndefinedOr(existing.convexServer)));
      if (!isOwnManagedRetry) throw nameTaken(name);
      const maybeBound = await documentOf(
        ctx.db,
        Option.flatMapNullishOr(Option.fromUndefinedOr(existing.convexServer), (server) => server.codeRepositoryId),
      );
      if (!Option.exists(maybeBound, (row) => repositoryMatchesDeploying(row, repository))) throw nameTaken(name);
      maybeExistingOrgId = Option.some(existing._id);
    } else {
      const maybeConflict = await deployingRepositoryConflict(ctx.db, { maybeOrganization: Option.none(), repository });
      if (Option.isSome(maybeConflict)) throw new ConvexError(maybeConflict.value);
    }

    const maybePendingId = Option.fromUndefinedOr(asked.pendingConnectionId);
    if (Option.isSome(maybePendingId)) {
      const maybePending = Option.fromNullOr(await ctx.db.get(maybePendingId.value));
      if (Option.isNone(maybePending) || maybePending.value.accountId !== account._id) {
        throw new ConvexError("This pending git-host connection is unavailable.");
      }
      if (maybePending.value.expiresAt <= Date.now()) {
        throw new ConvexError("This pending git-host connection has expired. Sign in again.");
      }
      const maybeAttached = Option.fromUndefinedOr(maybePending.value.organizationId);
      if (Option.isSome(maybeAttached) && !Option.exists(maybeExistingOrgId, (id) => id === maybeAttached.value)) {
        throw new ConvexError("This pending git-host connection is already attached to another organization.");
      }
    }

    return {
      accountId: account._id,
      ...optionalField("existingOrganizationId", maybeExistingOrgId),
    };
  },
});

/**
 * Creates an organization bound to its deploying GitHub repository and its Convex server, owned by the signed-in
 * person. Every organization MUST supply a valid, non-conflicting `repository` so an unbound organization can never
 * exist. Newly created organizations start with `awaitingFirstDeploy: true` until the bound repository's first deploy
 * completes (`organizationHandoff:markDeployed`).
 *
 * When `pendingConnectionId` is supplied (the `+ New` and `jive org create` flow), the server verifies ownership,
 * expiry, and push access to `repository`, checks that `repository` has no conflicting `package.json`, atomically
 * creates the organization with the sealed pending connection attached for single-use OIDC handoff, and commits the
 * starter `jive-abstract-organization` package (preinstalling the chosen `git-host` connector) to `repository`'s
 * default branch.
 */
export const create = action({
  args: {
    sessionToken: v.string(),
    name: v.string(),
    convexServer: convexServerChoice,
    repository: deployingRepository,
    pendingConnectionId: v.optional(v.id("pendingGitHostConnections")),
  },
  returns: v.object({
    name: v.string(),
    uuid: v.optional(v.string()),
    domain: v.optional(v.string()),
    convexServer: publicConvexServer,
    repository: v.object({ owner: v.string(), name: v.string() }),
    awaitingFirstDeploy: v.boolean(),
    starterCommitSha: v.optional(v.string()),
  }),
  handler: async (ctx, { sessionToken, name, convexServer: choice, repository, ...asked }) => {
    const maybePendingId = Option.fromUndefinedOr(asked.pendingConnectionId);
    if (choice.hosting === "selfHosted" && !/^https?:\/\/[^/\s]+/.test(choice.url)) {
      throw new ConvexError("A self-hosted Convex server's address is an http or https URL.");
    }
    const preflight = await ctx.runQuery(internal.organizations.preflightCreate, {
      sessionToken,
      name,
      hosting: choice.hosting,
      repository,
      ...optionalField("pendingConnectionId", maybePendingId),
    });

    let maybePendingCommitPlan = Option.none<{
      readonly accessToken: string;
      readonly defaultBranch: string;
      readonly alreadyInitialized: boolean;
      readonly gitHost: NonNullable<Option.Option.Value<ReturnType<typeof gitHostConnectorFor>>>;
    }>();

    if (Option.isSome(maybePendingId)) {
      const owned = await ctx.runQuery(internal.pendingGitHostConnections.readOwnedConnection, {
        sessionToken,
        pendingConnectionId: maybePendingId.value,
      });
      if (owned.status === "refused") throw new ConvexError(owned.reason);
      const { connection } = owned;
      const maybeSpec = gitHostConnectorFor(connection.system);
      if (Option.isNone(maybeSpec)) throw new ConvexError("This git-host connector is unavailable.");
      const maybeBlob = await openPendingCredential({
        sealed: connection.sealed,
        accountId: connection.accountId,
        system: connection.system,
      });
      if (Option.isNone(maybeBlob)) throw new ConvexError("The pending git-host credential could not be opened.");
      const maybeToken = accessTokenOfBlob(maybeBlob.value);
      if (Option.isNone(maybeToken)) throw new ConvexError("The pending git-host credential is invalid.");
      const repoPreflight = await preflightGitHubRepository({
        accessToken: maybeToken.value,
        organizationName: name,
        repository,
      });
      if (repoPreflight.status === "refused") throw new ConvexError(repoPreflight.reason);
      maybePendingCommitPlan = Option.some({
        accessToken: maybeToken.value,
        defaultBranch: repoPreflight.defaultBranch,
        alreadyInitialized: repoPreflight.alreadyInitialized,
        gitHost: maybeSpec.value,
      });
    }

    const publicRepository = { owner: repository.owner, name: repository.name };
    let publicServer: Infer<typeof publicConvexServer>;
    if (choice.hosting === "managed") {
      publicServer = await ctx.runAction(internal.organizationCreations.managed, {
        sessionToken,
        name,
        repository,
        ...optionalField("pendingConnectionId", maybePendingId),
      });
    } else {
      const created: ConvexServer = { hosting: "selfHosted", url: choice.url };
      const organizationId = await ctx.runMutation(internal.organizations.insert, {
        name,
        convexServer: created,
        createdByAccountId: preflight.accountId,
        sessionToken,
        repository,
        ...optionalField("pendingConnectionId", maybePendingId),
      });
      await ctx.runAction(components.accountKeys.convexServer.save, { organizationId, credential: choice.adminKey });
      publicServer = publicConvexServerOf(created);
    }

    let maybeStarterCommitSha = Option.none<string>();
    if (Option.isSome(maybePendingCommitPlan) && !maybePendingCommitPlan.value.alreadyInitialized) {
      const committed = await commitStarterOrganizationToGitHub({
        accessToken: maybePendingCommitPlan.value.accessToken,
        organizationName: name,
        repository,
        defaultBranch: maybePendingCommitPlan.value.defaultBranch,
        gitHost: maybePendingCommitPlan.value.gitHost,
      });
      if (committed.status === "refused") throw new ConvexError(committed.reason);
      if (committed.status === "committed") maybeStarterCommitSha = Option.some(committed.commitSha);
    }

    const maybeUuid = Option.fromNullOr(await ctx.runQuery(internal.organizations.uuidOfName, { name }));

    return {
      name,
      ...optionalField("uuid", maybeUuid),
      ...optionalField("domain", Option.map(maybeUuid, orgDomainOf)),
      convexServer: publicServer,
      repository: publicRepository,
      awaitingFirstDeploy: true,
      ...optionalField("starterCommitSha", maybeStarterCommitSha),
    };
  },
});

/**
 * Binds an existing unbound organization's Convex server to its deploying GitHub repository and GitHub owner.
 * Strictly gated to an owner of a non-registered organization whose server currently has no bound `codeRepositoryId`
 * and no conflicting `codeRepositories` or `githubOwner` record.
 */
export const bindRepository = mutation({
  args: {
    sessionToken: v.string(),
    organization: v.string(),
    repository: deployingRepository,
  },
  returns: v.object({
    organization: v.string(),
    repository: deployingRepository,
  }),
  handler: async (ctx, { sessionToken, organization: name, repository }) => {
    const { organization, role } = await memberOf(ctx.db, {
      maybeSession: await extendedSession(ctx.db, sessionToken, Option.some(ctx.scheduler)),
      name,
    });
    if (role !== "owner") throw new ConvexError(NOT_THE_OWNER);
    if (isRegisteredName(organization.name)) {
      throw new ConvexError(`${organization.name} is registered with Jive, so its repositories come from its registration.`);
    }
    const server = Option.getOrThrowWith(
      Option.fromUndefinedOr(organization.convexServer),
      () => new ConvexError(`${organization.name} has no Convex server yet.`),
    );
    await bindDeployingRepository(ctx.db, { organization, server, repository });
    return { organization: organization.name, repository };
  },
});

const deployTargetAnswer = v.union(
  v.object({ status: v.literal("allowed"), convexServer, mayManageEnvironment: v.boolean() }),
  v.object({ status: v.literal("refused"), reason: v.string() }),
);

/** The server and the repository that would deploy to it, and, when a person asks, their account. */
const deployTargetArgs = v.object({
  organizationId: v.id("organizations"),
  codeRepositoryId: v.id("codeRepositories"),
  askedByAccountId: v.optional(v.id("accounts")),
});

async function readDeployTarget(db: DatabaseReader, target: Infer<typeof deployTargetArgs>) {
  const { organizationId, codeRepositoryId } = target;
  const maybeAsker = Option.fromUndefinedOr(target.askedByAccountId);
  if (Option.isSome(maybeAsker) && !(await isOwnerOf(db, organizationId, maybeAsker.value))) return { status: "refused" as const, reason: NOT_A_MEMBER };
  const maybeOrganization = Option.fromNullOr(await db.get(organizationId));
  const maybeServer = Option.flatMapNullishOr(maybeOrganization, (organization) => organization.convexServer);
  return deployTargetOf({
    maybeOrganization,
    maybeRepository: Option.fromNullOr(await db.get(codeRepositoryId)),
    maybeBoundRepository: await documentOf(
      db,
      Option.flatMapNullishOr(maybeServer, (server) => server.codeRepositoryId),
    ),
  });
}

/** Whether this repository's pipeline may be provisioned to deploy to the organization's server (`model/deployTarget.ts`). Writes nothing. */
export const deployTarget = internalQuery({
  args: deployTargetArgs.fields,
  returns: deployTargetAnswer,
  handler: (ctx, target) => readDeployTarget(ctx.db, target),
});

const isUnbound = (server: ConvexServer): boolean => Option.isNone(Option.fromUndefinedOr(server.codeRepositoryId));

/** Decides the same again, then binds the server to the repository: one mutation, so two first deploys can't both bind it. */
export const bindConvexServer = internalMutation({
  args: deployTargetArgs.fields,
  returns: deployTargetAnswer,
  handler: async (ctx, target) => {
    const decided = await readDeployTarget(ctx.db, target);
    if (decided.status === "refused") return decided;
    const server = { ...decided.convexServer, codeRepositoryId: target.codeRepositoryId };
    if (isUnbound(decided.convexServer)) await ctx.db.patch(target.organizationId, { convexServer: server });
    return { ...decided, convexServer: server };
  },
});

/**
 * Binds a registered organization's server to the repository its registration names, once that repository has joined.
 * Throws when it is bound to any other: a deploy must not go on as if that were expected.
 */
export const bindConvexServerToRegistered = internalMutation({
  args: { organizationId: v.id("organizations"), githubRepositoryId: v.string() },
  returns: v.null(),
  handler: async (ctx, { organizationId, githubRepositoryId }) => {
    const maybeOrganization = Option.fromNullOr(await ctx.db.get(organizationId));
    const maybeServer = Option.flatMapNullishOr(maybeOrganization, (organization) => organization.convexServer);
    if (Option.isNone(maybeOrganization) || Option.isNone(maybeServer)) return;
    const server = maybeServer.value;
    const isRegistered = (repository: Doc<"codeRepositories">) =>
      repository.repositoryId === githubRepositoryId && repository.organizationId === organizationId;
    if (!isUnbound(server)) {
      if (Option.exists(await documentOf(ctx.db, Option.fromUndefinedOr(server.codeRepositoryId)), isRegistered)) return;
      throw new Error(`the Convex server of ${maybeOrganization.value.name} is bound to a repository other than the one its registration names`);
    }
    const repositories = await everyDocument(
      ctx.db.query("codeRepositories").withIndex("by_github_ids", (q) => q.eq("repositoryId", githubRepositoryId)),
      "rows of one GitHub repository",
    );
    const maybeRegistered = Arr.findFirst(repositories, isRegistered);
    if (Option.isSome(maybeRegistered)) await ctx.db.patch(organizationId, { convexServer: { ...server, codeRepositoryId: maybeRegistered.value._id } });
  },
});

/** Clients of `creator` read a creation that isn't refused as null. */
const encodeManagedRefusal = Schema.encodeSync(Schema.Struct({ managedRefusal: Schema.OptionFromNullOr(Schema.String) }));

/**
 * Which account the session is, and what it is told if it may not create a managed organization named `name`, or null
 * (`model/billing.ts`); any signed-in account may create a self-hosted one.
 */
export const creator = internalQuery({
  args: { sessionToken: v.string(), name: v.string() },
  returns: v.union(
    v.object({ status: v.literal("signedIn"), accountId: v.id("accounts"), managedRefusal: v.union(v.null(), v.string()) }),
    v.object({ status: v.literal("notSignedIn") }),
  ),
  handler: async (ctx, { sessionToken, name }) => {
    const maybeAccount = await signedInAccount(ctx.db, sessionToken);
    if (Option.isNone(maybeAccount)) return { status: "notSignedIn" as const };
    const account = maybeAccount.value;
    return {
      status: "signedIn" as const,
      accountId: account._id,
      ...encodeManagedRefusal({ managedRefusal: await refusalOfManagedCreation(ctx.db, { account, name }) }),
    };
  },
});

/** The managed servers, in `team`, of the organizations the session's account owns. */
export const ownedManagedServers = internalQuery({
  args: { sessionToken: v.string(), team: v.number() },
  returns: v.union(
    v.object({ status: v.literal("owner"), managed: v.array(v.object({ name: v.string(), url: v.string() })) }),
    v.object({ status: v.literal("ownsNone") }),
    v.object({ status: v.literal("notSignedIn") }),
  ),
  handler: async (ctx, { sessionToken, team }) => {
    const maybeAccount = await signedInAccount(ctx.db, sessionToken);
    if (Option.isNone(maybeAccount)) return { status: "notSignedIn" as const };
    const owned = await organizationsOwnedBy(ctx.db, maybeAccount.value._id);
    if (owned.length === 0) return { status: "ownsNone" as const };
    const managed = Arr.getSomes(
      owned.map((organization) =>
        pipe(
          managedServerOf(Option.fromUndefinedOr(organization.convexServer)),
          Option.filter((server) => server.team === team),
          Option.map(({ url }) => ({ name: organization.name, url })),
        ),
      ),
    );
    return { status: "owner" as const, managed: managed.sort((a, b) => a.name.localeCompare(b.name)) };
  },
});

/**
 * Records the account holding the `admin` platform role (`model/platformRole.ts`) as the owner of a registered
 * organization that has none: registrations make rows no account created. Only a name in `REGISTRATIONS`, on a row a
 * registration may take over, and never over a recorded owner. Answers whether it recorded one; a deployment with no
 * admin records none, and one with several refuses, since it can't tell which of them owns the organization.
 */
export const recordRegisteredOwner = internalMutation({
  args: { organizationName: v.string() },
  returns: v.boolean(),
  handler: async (ctx, { organizationName }) => {
    if (!isRegisteredName(organizationName)) throw new Error(`${organizationName} is not a registered organization, so a deploy records no owner on it`);
    const maybeUnowned = Option.filter(await organizationNamed(ctx.db, organizationName), (organization) =>
      Option.isNone(Option.fromUndefinedOr(organization.ownerAccountId)),
    );
    if (Option.isNone(maybeUnowned)) return false;
    const organization = maybeUnowned.value;
    if (!maySeedAdopt(organization)) throw new Error(`the organization ${organizationName} was created by a person, so a deploy records no owner on it`);
    const admins = await platformAdmins(ctx.db);
    if (admins.length > 1) throw new Error(`${admins.length} accounts hold the admin platform role, so a deploy can't tell which owns ${organizationName}`);
    const maybeAdmin = Arr.head(admins);
    if (Option.isNone(maybeAdmin)) return false;
    const owner = { ownerAccountId: maybeAdmin.value._id };
    await ctx.db.patch(organization._id, owner);
    await initializeOwnerMembership(ctx.db, { ...organization, ...owner });
    return true;
  },
});

/**
 * Removes a self-hosted organization its owner no longer wants, with what Jive keeps for it: its memberships, its
 * provisioning setting, its snapshots, its pending connection requests and its server's admin key. Only an owner, only a
 * self-hosted organization (a managed one has a deployment in Jive's team to remove too), and only once it has no code
 * repository and no connection, so nothing another record or component refers to is left pointing at it. The name is
 * free again afterwards.
 */
export const remove = mutation({
  args: { sessionToken: v.string(), name: v.string() },
  returns: v.null(),
  handler: async (ctx, { sessionToken, name }) => {
    const { organization, role } = await memberOf(ctx.db, { maybeSession: await liveSession(ctx.db, sessionToken), name });
    if (role !== "owner") throw new ConvexError(NOT_THE_OWNER);
    if (!Option.exists(Option.fromUndefinedOr(organization.convexServer), ({ hosting }) => hosting === "selfHosted"))
      throw new ConvexError("Only a self-hosted organization can be removed.");
    const repositories = await ctx.db
      .query("codeRepositories")
      .withIndex("by_organization", (q) => q.eq("organizationId", organization._id))
      .take(2);
    const maybeBoundId = Option.flatMapNullishOr(Option.fromUndefinedOr(organization.convexServer), (server) => server.codeRepositoryId);
    const onlyUnlaunchedInitialRepo =
      Option.contains(Option.fromUndefinedOr(organization.awaitingFirstDeploy), true) &&
      repositories.length === 1 &&
      Option.exists(Arr.head(repositories), ({ _id }) => Option.contains(maybeBoundId, _id));
    const hasBlockingRepositories = repositories.length > 0 && !onlyUnlaunchedInitialRepo;
    const { hasToken } = await ctx.runQuery(components.accountKeys.npmConnection.status, { organizationId: organization._id });
    if (hasBlockingRepositories || hasToken || (await readWorkflowConnections(ctx, organization._id)).length > 0) {
      throw new ConvexError("Remove the organization's repositories and connections first.");
    }
    for (const row of repositories) await ctx.db.delete(row._id);
    for (;;) {
      const pending = await ctx.db
        .query("pendingGitHostConnections")
        .withIndex("by_organization", (q) => q.eq("organizationId", organization._id))
        .take(256);
      if (pending.length === 0) break;
      for (const row of pending) await ctx.db.delete(row._id);
    }
    for (;;) {
      const memberships = await ctx.db
        .query("organizationMemberships")
        .withIndex("by_organization_and_account", (q) => q.eq("organizationId", organization._id))
        .take(256);
      if (memberships.length === 0) break;
      for (const row of memberships) await ctx.db.delete(row._id);
    }
    for (;;) {
      const implementations = await ctx.db
        .query("resourceImplementations")
        .withIndex("by_organization_and_kind", (q) => q.eq("organizationId", organization._id))
        .take(256);
      if (implementations.length === 0) break;
      for (const row of implementations) await ctx.db.delete(row._id);
    }
    for (;;) {
      const snapshots = await ctx.db
        .query("organizationSnapshots")
        .withIndex("by_organization", (q) => q.eq("organizationId", organization._id))
        .take(256);
      if (snapshots.length === 0) break;
      for (const row of snapshots) await ctx.db.delete(row._id);
    }
    for (;;) {
      const requests = await ctx.db
        .query("connectionRequests")
        .withIndex("by_organization", (q) => q.eq("organizationId", organization._id))
        .take(256);
      if (requests.length === 0) break;
      for (const row of requests) await ctx.db.delete(row._id);
    }
    for (;;) {
      const syncStates = await ctx.db
        .query("orgSessionSyncState")
        .withIndex("by_organization", (q) => q.eq("organizationId", organization._id))
        .take(256);
      if (syncStates.length === 0) break;
      for (const row of syncStates) await ctx.db.delete(row._id);
    }
    for (;;) {
      const syncOutbox = await ctx.db
        .query("orgSessionSyncOutbox")
        .withIndex("by_organization_and_seq", (q) => q.eq("organizationId", organization._id))
        .take(256);
      if (syncOutbox.length === 0) break;
      for (const row of syncOutbox) await ctx.db.delete(row._id);
    }
    await ctx.runMutation(components.accountKeys.convexServer.remove, { organizationId: organization._id });
    await ctx.db.delete(organization._id);
  },
});

export const isNameTaken = internalQuery({
  args: { name: v.string() },
  returns: v.boolean(),
  handler: async (ctx, { name }) => Option.isSome(await organizationNamed(ctx.db, name)),
});

/** Records a new organization bound to its deploying repository, owned by its creator, with `awaitingFirstDeploy: true`. */
export const insert = internalMutation({
  args: {
    name: v.string(),
    convexServer,
    createdByAccountId: v.id("accounts"),
    sessionToken: v.optional(v.string()),
    repository: deployingRepository,
    pendingConnectionId: v.optional(v.id("pendingGitHostConnections")),
  },
  returns: v.id("organizations"),
  handler: async (ctx, { name, convexServer, createdByAccountId, repository, ...asked }) => {
    const maybeToken = Option.fromUndefinedOr(asked.sessionToken);
    if (Option.isSome(maybeToken)) {
      const maybeAccount = Option.filter(await signedInAccount(ctx.db, maybeToken.value), ({ _id }) => _id === createdByAccountId);
      const account = Option.getOrThrowWith(maybeAccount, notSignedIn);
      const maybeRefusal = convexServer.hosting === "managed" ? await refusalOfManagedCreation(ctx.db, { account, name }) : Option.none();
      if (Option.isSome(maybeRefusal)) throw new ConvexError(maybeRefusal.value);
    }
    const maybeInvalid = validateDeployingRepository(repository);
    if (Option.isSome(maybeInvalid)) throw new ConvexError(maybeInvalid.value);
    const maybePendingId = Option.fromUndefinedOr(asked.pendingConnectionId);
    const maybeReservation = await reservationOf(ctx.db, name);
    if (
      Option.exists(maybeReservation, ({ accountId }) => convexServer.hosting !== "managed" || accountId !== createdByAccountId || Option.isNone(maybeToken))
    ) {
      throw new ConvexError("The organization name is reserved for managed creation.");
    }
    const maybeExisting = await organizationNamed(ctx.db, name);
    if (Option.isSome(maybeExisting)) {
      const existing = maybeExisting.value;
      const isThisCreation =
        Option.isSome(maybeReservation) &&
        Option.contains(Option.fromUndefinedOr(existing.createdByAccountId), createdByAccountId) &&
        Option.exists(Option.fromUndefinedOr(existing.convexServer), ({ url, hosting }) => url === convexServer.url && hosting === convexServer.hosting);
      if (isThisCreation && (await organizationsOwnedBy(ctx.db, createdByAccountId)).some(({ _id }) => _id === existing._id)) {
        const maybeBound = await documentOf(
          ctx.db,
          Option.flatMapNullishOr(Option.fromUndefinedOr(existing.convexServer), (server) => server.codeRepositoryId),
        );
        if (!Option.exists(maybeBound, (row) => repositoryMatchesDeploying(row, repository))) throw nameTaken(name);
        if (Option.isSome(maybePendingId)) {
          const maybePending = Option.fromNullOr(await ctx.db.get(maybePendingId.value));
          if (Option.isNone(maybePending) || maybePending.value.accountId !== createdByAccountId) {
            throw new ConvexError("This pending git-host connection is unavailable.");
          }
          if (maybePending.value.expiresAt <= Date.now()) {
            throw new ConvexError("This pending git-host connection has expired. Sign in again.");
          }
          if (Option.exists(Option.fromUndefinedOr(maybePending.value.organizationId), (id) => id !== existing._id)) {
            throw new ConvexError("This pending git-host connection is already attached to another organization.");
          }
          if (Option.isNone(Option.fromUndefinedOr(maybePending.value.organizationId))) {
            await ctx.db.patch(maybePendingId.value, { organizationId: existing._id, reach: [repository.owner.toLowerCase()] });
          }
        }
        return existing._id;
      }
      throw nameTaken(name);
    }
    const maybeConflict = await deployingRepositoryConflict(ctx.db, { maybeOrganization: Option.none(), repository });
    if (Option.isSome(maybeConflict)) throw new ConvexError(maybeConflict.value);
    if (Option.isSome(maybePendingId)) {
      const maybePending = Option.fromNullOr(await ctx.db.get(maybePendingId.value));
      if (Option.isNone(maybePending) || maybePending.value.accountId !== createdByAccountId) {
        throw new ConvexError("This pending git-host connection is unavailable.");
      }
      if (maybePending.value.expiresAt <= Date.now()) {
        throw new ConvexError("This pending git-host connection has expired. Sign in again.");
      }
      if (Option.isSome(Option.fromUndefinedOr(maybePending.value.organizationId))) {
        throw new ConvexError("This pending git-host connection is already attached to another organization.");
      }
    }
    const maybeCreator = Option.fromNullOr(await ctx.db.get(createdByAccountId));
    const paidByCreator = convexServer.hosting === "managed" && Option.exists(maybeCreator, (creator) => !isPlatformAdmin(creator));
    const organizationId = await ctx.db.insert("organizations", {
      name,
      uuid: generateOrganizationUuid(),
      convexServer,
      createdByAccountId,
      ownerAccountId: createdByAccountId,
      githubOwner: { id: repository.ownerImmutableId, login: repository.owner },
      awaitingFirstDeploy: true,
      ...(convexServer.hosting === "managed" ? { billingTier: effectiveBillingTier({ name, maybeBillingTier: Option.none() }) } : {}),
      ...(paidByCreator ? { paidByAccountId: createdByAccountId } : {}),
    });
    const codeRepositoryId = await ctx.db.insert("codeRepositories", {
      organizationId,
      repositoryId: repository.immutableId,
      repositoryOwnerId: repository.ownerImmutableId,
      owner: repository.owner,
      name: repository.name,
    });
    await ctx.db.patch(organizationId, { convexServer: { ...convexServer, codeRepositoryId } });
    if (Option.isSome(maybePendingId)) {
      await ctx.db.patch(maybePendingId.value, { organizationId, reach: [repository.owner.toLowerCase()] });
    }
    await initializeOwnerMembership(ctx.db, Option.getOrThrow(Option.fromNullOr(await ctx.db.get(organizationId))));
    await ctx.db.insert("resourceImplementations", { organizationId, kind: "convex-deployment", implementation: CONVEX_DEPLOYMENT_IMPLEMENTATION });
    await ctx.scheduler.runAfter(0, internal.organizations.provisionOrgDns, { organizationId });
    return organizationId;
  },
});

/** Records the Convex server of an organization that exists already (one from `model/registrations.ts`). */
export const recordConvexServer = internalMutation({
  args: { organizationId: v.id("organizations"), convexServer },
  returns: v.null(),
  handler: async (ctx, { organizationId, convexServer }) => {
    await ctx.db.patch(organizationId, { convexServer });
  },
});

/** The organization's name and Convex server, for `provision`. */
export const convexServerOf = internalQuery({
  args: { organizationId: v.id("organizations") },
  returns: v.union(v.null(), v.object({ name: v.string(), convexServer: v.optional(convexServer) })),
  handler: async (ctx, { organizationId }) =>
    Option.match(Option.fromNullOr(await ctx.db.get(organizationId)), { onNone: () => {}, onSome: Struct.pick(["name", "convexServer"]) }),
});

/**
 * A member's organization's recorded server address. Missing, nonmember and unauthenticated reads all return null.
 * Build planning uses its separately verified, repository-scoped CI route.
 */
export const convexServerUrl = query({
  args: { name: v.string(), sessionToken: v.optional(v.string()) },
  returns: v.union(v.null(), v.string()),
  handler: async (ctx, { name, ...presented }) => {
    const maybeToken = Option.fromUndefinedOr(presented.sessionToken);
    const maybeSession = Option.isNone(maybeToken) ? Option.none() : await liveSession(ctx.db, maybeToken.value);
    if (Option.isNone(maybeSession)) return;
    const maybeOrganization = await organizationNamed(ctx.db, name);
    if (Option.isNone(maybeOrganization) || Option.isNone(await membershipIn(ctx.db, maybeOrganization.value._id, maybeSession.value.accountId))) return;
    return Option.match(Option.fromUndefinedOr(maybeOrganization.value.convexServer), { onNone: () => {}, onSome: ({ url }) => url });
  },
});

/**
 * Each managed organization's Convex usage this calendar month (UTC), as its deployment reports it
 * (`model/convexDeploymentUsage.ts`), for the organizations the caller's account owns: Convex bills Jive's team as one
 * bill, so this is what each organization costs. Read with Jive's team access token, so only from a server recorded in Jive's
 * own team: the token never goes to another team's deployment. A self-hosted organization, or one with no server, is
 * not listed. One whose deployment does not answer is listed as `unavailable`, never with what it answered.
 */
export const usage = action({
  args: { sessionToken: v.string() },
  returns: v.array(
    v.object({
      name: v.string(),
      usage: v.union(
        v.object({ status: v.literal("measured"), seedStatus: currentMonthUsage.fields.seedStatus, metrics: currentMonthUsage.fields.metrics }),
        v.object({ status: v.literal("unavailable"), reason: v.string() }),
      ),
    }),
  ),
  handler: async (ctx, { sessionToken }) => {
    const maybeReader = usageReader();
    // No server is in team 0, so without a team this still says whether the caller is signed in and owns anything.
    const team = Option.match(maybeReader, { onNone: () => 0, onSome: (reader) => reader.team });
    const caller = await ctx.runQuery(internal.organizations.ownedManagedServers, { sessionToken, team });
    if (caller.status === "notSignedIn") throw notSignedIn();
    if (caller.status === "ownsNone") throw new ConvexError(NOT_THE_OWNER);
    const { token } = Option.getOrThrowWith(maybeReader, () => new ConvexError("This Jive server has no Convex team to read usage from."));
    const result = await Promise.all(
      caller.managed.map(async ({ name, url }) => {
        try {
          return { name, usage: { status: "measured" as const, ...(await readCurrentMonthUsage({ deploymentUrl: url, token })) } };
        } catch {
          return { name, usage: { status: "unavailable" as const, reason: "Its Convex deployment did not report its usage." } };
        }
      }),
    );
    const current = await ctx.runQuery(internal.organizations.ownedManagedServers, { sessionToken, team });
    if (current.status === "notSignedIn") throw notSignedIn();
    if (current.status !== "owner") throw new ConvexError(NOT_A_MEMBER);
    return result.filter(({ name }) =>
      current.managed.some((server) => server.name === name && caller.managed.some((previous) => previous.name === name && previous.url === server.url)),
    );
  },
});

/** Where a page of organizations starts, as Convex takes it and these functions pass it on: null for the first, and after the last. */
const encodeCursor = Schema.encodeSync(Schema.Struct({ cursor: Schema.OptionFromNullOr(Schema.String) }));

/** How many organizations one page of `membershipCounts` reads, each with one read of whether it has an owner. */
const ORGANIZATIONS_COUNTED_AT_ONCE = 512;

const membershipCountsAnswer = v.object({ organizations: v.number(), withoutOwner: v.number(), registeredWithOwner: v.number() });
const membershipCountsPageAnswer = v.object({ counts: membershipCountsAnswer, cursor: v.union(v.string(), v.null()) });

/** `membershipCounts` of one page of organizations, and where the next page starts. */
export const membershipCountsPage = internalQuery({
  args: { cursor: v.union(v.string(), v.null()) },
  returns: membershipCountsPageAnswer,
  handler: async (ctx, start) => {
    const page = await ctx.db
      .query("organizations")
      .withIndex("by_creation_time")
      .paginate({ ...start, numItems: ORGANIZATIONS_COUNTED_AT_ONCE });
    const counted = await Promise.all(
      page.page.map(async ({ _id, name }) => ({
        isRegistered: isRegisteredName(name),
        hasOwner: Option.isSome(
          Option.fromNullOr(
            await ctx.db
              .query("organizationMemberships")
              .withIndex("by_organization_and_role", (q) => q.eq("organizationId", _id).eq("role", "owner"))
              .first(),
          ),
        ),
      })),
    );
    return {
      counts: {
        organizations: counted.length,
        withoutOwner: counted.filter(({ hasOwner }) => !hasOwner).length,
        registeredWithOwner: counted.filter(({ isRegistered, hasOwner }) => isRegistered && hasOwner).length,
      },
      ...encodeCursor({ cursor: page.isDone ? Option.none() : Option.some(page.continueCursor) }),
    };
  },
});

/**
 * How many organizations a live account can reach, as numbers only: the deploy prints them, so a deploy that left a
 * registered organization with no owner shows it. `registeredWithOwner` counts `REGISTRATIONS` that exist here and have
 * an owner membership; `withoutOwner` counts every organization that has none, which no account can see. It reads every
 * organization, a page at a time, so the numbers are whole however many there are.
 */
export const membershipCounts = internalAction({
  args: {},
  returns: membershipCountsAnswer,
  handler: async (ctx): Promise<Infer<typeof membershipCountsAnswer>> => {
    let organizations = 0;
    let withoutOwner = 0;
    let registeredWithOwner = 0;
    let maybeCursor: Option.Option<string> = Option.none();
    do {
      const page: Infer<typeof membershipCountsPageAnswer> = await ctx.runQuery(
        internal.organizations.membershipCountsPage,
        encodeCursor({ cursor: maybeCursor }),
      );
      organizations += page.counts.organizations;
      withoutOwner += page.counts.withoutOwner;
      registeredWithOwner += page.counts.registeredWithOwner;
      maybeCursor = Option.fromNullOr(page.cursor);
    } while (Option.isSome(maybeCursor));
    return { organizations, withoutOwner, registeredWithOwner };
  },
});

const namedOrganization = { sessionToken: v.string(), name: v.string() };

/** The caller's membership in the organization they name, for a read, which leaves the session's end alone. */
const readingMember = async (db: DatabaseReader, { sessionToken, name }: { readonly sessionToken: string; readonly name: string }) =>
  memberOf(db, { maybeSession: await liveSession(db, sessionToken), name });

/** What an organization is connected to and can be, with the resources under each (`model/organizationConnectors.ts`), for its members. */
export const connectors = query({
  args: namedOrganization,
  returns: v.array(organizationConnector),
  handler: async (ctx, named) => readConnectors(ctx, (await readingMember(ctx.db, named)).organization),
});

/** Categories, installed connectors and attached accounts for a member of the organization. */
export const connectorGroups = query({
  args: namedOrganization,
  returns: organizationConnectorGroups,
  handler: async (ctx, named) => {
    const { organization, role } = await readingMember(ctx.db, named);
    return await readConnectorGroups(ctx, organization, role === "owner");
  },
});

const requiredResourceAnswer = v.object({
  name: v.string(),
  provider: v.string(),
  type: v.string(),
  label: v.string(),
  chosen: v.boolean(),
});

/** Read-only compatibility shim for pre-0.84.0 clients: every organization is now bound at creation. */
export const requiredResources = query({
  args: namedOrganization,
  returns: v.array(requiredResourceAnswer),
  handler: async (ctx, named) => {
    await readingMember(ctx.db, named);
    return [];
  },
});

type Workflow = Extract<PublishedWorkflowMetadata, { status: "ready" }>["workflows"][number];
type WorkflowResource = Workflow["resources"][number];
type ResourceConnection = Awaited<ReturnType<typeof readWorkflowResourceConnections>>[number];

/** The fields of the catalog clients read as null for none. */
const encodeVersion = Schema.encodeSync(Schema.Struct({ version: Schema.OptionFromNullOr(Schema.String) }));
const encodeBinding = Schema.encodeSync(
  Schema.Struct({
    binding: Schema.OptionFromNullOr(Schema.Struct({ connectionId: Schema.String, resourceId: Schema.String, resourceName: Schema.String })),
  }),
);

/** A resource a workflow declares and whether a connection here can hold it. */
function catalogResourceOf(resource: WorkflowResource, connections: ReadonlyArray<ResourceConnection>) {
  const matching = connections.filter(({ types }) => types.some(({ provider, type }) => provider === resource.provider && type === resource.type));
  return { ...resource, connectorPresent: matching.length > 0, ...encodeBinding({ binding: Option.none() }) };
}

/** What a package published, once Jive has read it. */
const publishedBy = (row: Doc<"publicPackageNames">): Option.Option<PublishedWorkflowMetadata> =>
  Option.map(Option.fromUndefinedOr(row.workflowMetadata), ({ value }) => value);
const workflowsPublishedBy = (row: Doc<"publicPackageNames">): ReadonlyArray<Workflow> =>
  Option.match(publishedBy(row), { onNone: () => [], onSome: (metadata) => (metadata.status === "ready" ? metadata.workflows : []) });

/** Public workflow packages, annotated only with the signed-in member's organization data. */
export const workflowCatalog = query({
  args: namedOrganization,
  returns: workflowCatalogAnswer,
  handler: async (ctx, named): Promise<Infer<typeof workflowCatalogAnswer>> => {
    const { organization, role } = await readingMember(ctx.db, named);
    const packages = await ctx.db
      .query("publicPackageNames")
      .withIndex("by_kind_and_name", (q) => q.eq("kind", "workflow"))
      .take(1024);
    const declared = packages.flatMap(workflowsPublishedBy);
    const connections = declared.some(({ resources }) => resources.length > 0) ? await readWorkflowResourceConnections(ctx, organization) : [];
    return {
      canManage: role === "owner",
      packages: packages.map((row) => {
        const maybeMetadata = publishedBy(row);
        return {
          name: row.name,
          npmUrl: "https://www.npmjs.com/package/" + encodeURIComponent(row.name),
          status: Option.match(maybeMetadata, { onNone: () => "pending" as const, onSome: ({ status }) => status }),
          ...encodeVersion({ version: Option.flatMapNullishOr(maybeMetadata, (metadata) => metadata.version) }),
          workflows: workflowsPublishedBy(row).map((workflow) => ({
            name: workflow.name,
            resources: workflow.resources.map((resource) => catalogResourceOf(resource, connections)),
          })),
        };
      }),
    };
  },
});

const memberServerAnswer = v.object({ role: v.union(v.literal("owner"), v.literal("member")), convexServer: v.optional(convexServer) });

/** The organization's server and the caller's role, for a member; anyone else is refused. */
export const memberServer = internalQuery({
  args: namedOrganization,
  returns: memberServerAnswer,
  handler: async (ctx, named) => {
    const { organization, role } = await readingMember(ctx.db, named);
    return { role, ...Struct.pick(organization, ["convexServer"]) };
  },
});

/** `memberServer`, asked before an action reads the server and again after. */
async function askMemberServer(ctx: Pick<ActionCtx, "runQuery">, named: { sessionToken: string; name: string }) {
  const answer: Infer<typeof memberServerAnswer> = await ctx.runQuery(internal.organizations.memberServer, named);
  return { role: answer.role, maybeServer: Option.fromUndefinedOr(answer.convexServer) };
}

/** The address Jive's team token may be sent to: a managed server recorded in Jive's own team. */
const readableServer = (maybeServer: Option.Option<ConvexServer>): Option.Option<{ readonly url: string; readonly team: number; readonly token: string }> =>
  Option.flatMap(usageReader(), ({ team, token }) =>
    Option.map(
      Option.filter(managedServerOf(maybeServer), (server) => server.team === team),
      ({ url }) => ({ url, team, token }),
    ),
  );

const billingAnswer = v.union(
  v.object({ hosting: v.literal("none") }),
  v.object({ hosting: v.literal("selfHosted") }),
  v.object({
    hosting: v.literal("managed"),
    usage: v.union(measuredBilling, v.object({ status: v.literal("unavailable") }), v.object({ status: v.literal("ownersOnly") })),
  }),
);
type BillingAnswer = Infer<typeof billingAnswer>;
const UNAVAILABLE_USAGE = { hosting: "managed", usage: { status: "unavailable" } } as const;
const OWNERS_ONLY = { hosting: "managed", usage: { status: "ownersOnly" } } as const;

/** What is said of billing before any usage is read: how the server is hosted, and that only owners see a managed one's use. */
function billingWithoutUsage(maybeServer: Option.Option<ConvexServer>, role: "owner" | "member"): Option.Option<BillingAnswer> {
  if (Option.isNone(maybeServer)) return Option.some({ hosting: "none" });
  if (maybeServer.value.hosting !== "managed") return Option.some({ hosting: "selfHosted" });
  return role === "owner" ? Option.none() : Option.some(OWNERS_ONLY);
}

/**
 * How the organization's server is hosted, for its members, and for an owner, what a managed one used this month and its
 * projected cost (`model/organizationBilling.ts`), read as `usage` reads it. The role is decided before the read and again after.
 */
export const billing = action({
  args: namedOrganization,
  returns: billingAnswer,
  handler: async (ctx, named): Promise<BillingAnswer> => {
    const before = await askMemberServer(ctx, named);
    const maybeAnswer = billingWithoutUsage(before.maybeServer, before.role);
    if (Option.isSome(maybeAnswer)) return maybeAnswer.value;
    const maybeReadable = readableServer(before.maybeServer);
    if (Option.isNone(maybeReadable)) return UNAVAILABLE_USAGE;
    const { url, token } = maybeReadable.value;
    const read = await readCurrentMonthUsage({ deploymentUrl: url, token }).then(Result.succeed, Result.fail);
    const after = await askMemberServer(ctx, named);
    if (after.role !== "owner") return OWNERS_ONLY;
    if (Result.isFailure(read) || !Option.exists(after.maybeServer, (server) => server.url === url)) return UNAVAILABLE_USAGE;
    return { hosting: "managed", usage: billingOf({ usage: read.success, now: Date.now() }) };
  },
});

/** Owners subscribe to current-period usage for their current deployment. Members can see hosting only. */
export const billingSnapshot = query({
  args: namedOrganization,
  returns: v.union(v.null(), billingAnswer),
  handler: async (ctx, named) => {
    const { organization, role } = await readingMember(ctx.db, named);
    const maybeServer = Option.fromUndefinedOr(organization.convexServer);
    const maybeAnswer = billingWithoutUsage(maybeServer, role);
    if (Option.isSome(maybeAnswer)) return maybeAnswer.value;
    if (Option.isNone(readableServer(maybeServer))) return UNAVAILABLE_USAGE;
    const maybeRead = Option.flatMapNullishOr(await snapshotOf(ctx.db, organization._id), (snapshot) => snapshot.billing);
    const maybeStorage = await storageOf(ctx.db, { organizationId: organization._id, maybeServer });
    return Option.match(
      Option.filter(maybeRead, ({ target }) => isTargetOf(maybeServer, target)),
      {
        onNone: () => {},
        onSome: ({ month, value }) =>
          month !== utcMonth(Date.now())
            ? UNAVAILABLE_USAGE
            : { hosting: "managed" as const, usage: value.status === "unavailable" ? value : withStorage(value, { maybeStorage, now: Date.now() }) },
      },
    );
  },
});

/**
 * How many organizations one page of `initializeMemberships` migrates. Each takes up to two reads (its owner's account and
 * membership) and two writes, each of which reads the document it writes.
 */
const ORGANIZATIONS_MIGRATED_AT_ONCE = 512;

const pageCursor = v.object({ cursor: v.union(v.string(), v.null()) });

/** `initializeMemberships` for one page of organizations, and where the next page starts. */
export const initializeMembershipsPage = internalMutation({
  args: pageCursor.fields,
  returns: pageCursor,
  handler: async (ctx, start) => {
    const page = await ctx.db
      .query("organizations")
      .withIndex("by_creation_time")
      .paginate({ ...start, numItems: ORGANIZATIONS_MIGRATED_AT_ONCE });
    for (const organization of page.page) await initializeOwnerMembership(ctx.db, organization);
    return encodeCursor({ cursor: page.isDone ? Option.none() : Option.some(page.continueCursor) });
  },
});

/**
 * Migrates existing owners once; deleting a membership after this is permanent across deployments. It reads every
 * organization, a page at a time, each page a transaction of its own; migrating one organization is whole within its page.
 */
export const initializeMemberships = internalAction({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    let maybeCursor: Option.Option<string> = Option.none();
    do {
      const page: Infer<typeof pageCursor> = await ctx.runMutation(internal.organizations.initializeMembershipsPage, encodeCursor({ cursor: maybeCursor }));
      maybeCursor = Option.fromNullOr(page.cursor);
    } while (Option.isSome(maybeCursor));
  },
});

const encodeNoUuid = Schema.encodeSync(Schema.Tuple([Schema.Literal("uuid"), Schema.OptionFromUndefinedOr(Schema.Never)]));
const BACKFILL_UUID_BATCH_SIZE = 100;
const DNS_RECONCILE_PAGE_SIZE = 64;

/** Public read-only lookup of an organization's non-sensitive domain identity by its immutable UUID. */
export const byUuid = query({
  args: { uuid: v.string() },
  returns: v.union(v.null(), v.object({ uuid: v.string(), name: v.string(), domain: v.string() })),
  handler: async (ctx, { uuid }) => {
    const maybeNormalized = parseOrganizationUuid(uuid);
    if (Option.isNone(maybeNormalized)) return;
    const normalized = maybeNormalized.value;
    const maybeOrganization = Option.fromNullOr(
      await ctx.db
        .query("organizations")
        .withIndex("by_uuid", (q) => q.eq("uuid", normalized))
        .unique(),
    );
    return Option.match(maybeOrganization, {
      onNone: () => {},
      onSome: (organization) => ({
        uuid: normalized,
        name: organization.name,
        domain: orgDomainOf(normalized),
      }),
    });
  },
});

/** Reads an organization's immutable UUID by name, for internal creation flows. */
export const uuidOfName = internalQuery({
  args: { name: v.string() },
  returns: v.union(v.null(), v.string()),
  handler: async (ctx, { name }) =>
    Option.match(
      Option.flatMapNullishOr(await organizationNamed(ctx.db, name), (organization) => organization.uuid),
      { onNone: () => {}, onSome: (uuid) => uuid },
    ),
});

/** Resolves an organization's immutable UUID to its current Convex HTTP site origin for authenticated edge proxying. */
export const originByUuid = internalQuery({
  args: { uuid: v.string() },
  returns: v.union(v.null(), v.object({ uuid: v.string(), name: v.string(), convexSiteUrl: v.string() })),
  handler: async (ctx, { uuid }) => {
    const maybeNormalized = parseOrganizationUuid(uuid);
    if (Option.isNone(maybeNormalized)) return;
    const normalized = maybeNormalized.value;
    const maybeOrganization = Option.fromNullOr(
      await ctx.db
        .query("organizations")
        .withIndex("by_uuid", (q) => q.eq("uuid", normalized))
        .unique(),
    );
    if (Option.isNone(maybeOrganization)) return;
    const maybeSiteUrl = Option.flatMap(
      Option.flatMapNullishOr(Option.fromUndefinedOr(maybeOrganization.value.convexServer), (server) => server.url),
      convexSiteUrlOf,
    );
    return Option.match(maybeSiteUrl, {
      onNone: () => {},
      onSome: (convexSiteUrl) => ({
        uuid: normalized,
        name: maybeOrganization.value.name,
        convexSiteUrl,
      }),
    });
  },
});

/**
 * Idempotently assigns an immutable RFC-4122 lowercase UUID to legacy organizations missing `uuid`, in bounded batches
 * of 100 rows using the `by_uuid` index (zero unbounded scans). Existing UUIDs are never overwritten.
 */
export const backfillMissingUuids = internalMutation({
  args: {},
  returns: v.object({ updated: v.number(), hasMore: v.boolean() }),
  handler: async (ctx) => {
    const missing = await ctx.db
      .query("organizations")
      .withIndex("by_uuid", (q) => q.eq(...encodeNoUuid(["uuid", Option.none()])))
      .take(BACKFILL_UUID_BATCH_SIZE);
    let updated = 0;
    for (const organization of missing) {
      if (Option.isSome(Option.fromUndefinedOr(organization.uuid))) continue;
      await ctx.db.patch(organization._id, { uuid: generateOrganizationUuid() });
      updated += 1;
    }
    return { updated, hasMore: missing.length === BACKFILL_UUID_BATCH_SIZE };
  },
});

const orgDnsTargetRecord = v.object({
  organizationId: v.id("organizations"),
  name: v.string(),
  uuid: v.optional(v.string()),
  convexSiteHost: v.optional(v.string()),
});

/** Reads one organization's UUID and Convex site hostname for DNS CNAME provisioning. */
export const dnsTarget = internalQuery({
  args: { organizationId: v.id("organizations") },
  returns: v.union(v.null(), orgDnsTargetRecord),
  handler: async (ctx, { organizationId }) => {
    const maybeOrganization = Option.fromNullOr(await ctx.db.get(organizationId));
    if (Option.isNone(maybeOrganization)) return;
    const organization = maybeOrganization.value;
    const maybeSiteHost = Option.flatMap(
      Option.flatMapNullishOr(Option.fromUndefinedOr(organization.convexServer), (server) => server.url),
      convexSiteHostOf,
    );
    return {
      organizationId: organization._id,
      name: organization.name,
      ...optionalField("uuid", Option.fromUndefinedOr(organization.uuid)),
      ...optionalField("convexSiteHost", maybeSiteHost),
    };
  },
});

const orgDnsTargetsPageAnswer = v.object({
  organizationIds: v.array(v.id("organizations")),
  cursor: v.union(v.string(), v.null()),
});

/** Paginated list of organization IDs for bounded DNS reconciliation (zero unbounded scans). */
export const dnsTargetsPage = internalQuery({
  args: { cursor: v.union(v.string(), v.null()) },
  returns: orgDnsTargetsPageAnswer,
  handler: async (ctx, args) => {
    const page = await ctx.db
      .query("organizations")
      .withIndex("by_creation_time")
      .paginate({ ...args, numItems: DNS_RECONCILE_PAGE_SIZE });
    return {
      organizationIds: page.page.map(({ _id }) => _id),
      ...encodeCursor({ cursor: page.isDone ? Option.none() : Option.some(page.continueCursor) }),
    };
  },
});

const provisionOrgDnsResult = v.union(
  v.object({
    status: v.union(v.literal("created"), v.literal("updated"), v.literal("unchanged")),
    recordId: v.string(),
    domain: v.string(),
    target: v.string(),
    proxied: v.boolean(),
  }),
  v.object({ status: v.literal("skipped"), reason: v.string() }),
  v.object({ status: v.literal("failed"), reason: v.string() }),
);

/**
 * Idempotently creates or updates `<org-uuid>.org.jive.sh` in Cloudflare DNS.
 * Fails open cleanly (`status: "skipped"`) when Cloudflare env vars are not configured so org creation never crashes.
 */
export const provisionOrgDns = internalAction({
  args: { organizationId: v.id("organizations") },
  returns: provisionOrgDnsResult,
  handler: async (ctx, { organizationId }): Promise<Infer<typeof provisionOrgDnsResult>> => {
    const maybeConfig = orgDnsConfig();
    if (Option.isNone(maybeConfig)) {
      return { status: "skipped", reason: "Cloudflare DNS credentials are not configured on this server." };
    }
    const maybeRecord = Option.fromNullOr(await ctx.runQuery(internal.organizations.dnsTarget, { organizationId }));
    if (Option.isNone(maybeRecord)) {
      return { status: "skipped", reason: "Organization no longer exists." };
    }
    const record = maybeRecord.value;
    const maybeUuid = Option.flatMap(Option.fromUndefinedOr(record.uuid), parseOrganizationUuid);
    if (Option.isNone(maybeUuid)) {
      return { status: "skipped", reason: "Organization does not have an assigned UUID yet." };
    }
    const maybeTarget = resolveOrgDnsTarget({
      config: maybeConfig.value,
      maybeConvexSiteHost: Option.fromUndefinedOr(record.convexSiteHost),
    });
    if (Option.isNone(maybeTarget)) {
      return { status: "skipped", reason: "Organization has no Convex site hostname for unproxied DNS." };
    }
    const outcome = await upsertOrgDnsCname({
      config: maybeConfig.value,
      uuid: maybeUuid.value,
      target: maybeTarget.value,
    });
    if (outcome.status === "failed") {
      console.error(`Failed to provision DNS for organization "${record.name}" (${maybeUuid.value}): ${outcome.reason}`);
    }
    return outcome;
  },
});

const reconcileAllOrgDnsResult = v.object({
  configured: v.boolean(),
  created: v.number(),
  updated: v.number(),
  unchanged: v.number(),
  skipped: v.number(),
  failed: v.number(),
});

/** Reconciles `<org-uuid>.org.jive.sh` Cloudflare CNAME records across all existing organizations in bounded pages. */
export const reconcileAllOrgDns = internalAction({
  args: {},
  returns: reconcileAllOrgDnsResult,
  handler: async (ctx): Promise<Infer<typeof reconcileAllOrgDnsResult>> => {
    if (Option.isNone(orgDnsConfig())) {
      return { configured: false, created: 0, updated: 0, unchanged: 0, skipped: 0, failed: 0 };
    }
    let created = 0;
    let updated = 0;
    let unchanged = 0;
    let skipped = 0;
    let failed = 0;
    let maybeCursor: Option.Option<string> = Option.none();
    do {
      const page: Infer<typeof orgDnsTargetsPageAnswer> = await ctx.runQuery(internal.organizations.dnsTargetsPage, encodeCursor({ cursor: maybeCursor }));
      for (const organizationId of page.organizationIds) {
        const result: Infer<typeof provisionOrgDnsResult> = await ctx.runAction(internal.organizations.provisionOrgDns, { organizationId });
        if (result.status === "created") created += 1;
        else if (result.status === "updated") updated += 1;
        else if (result.status === "unchanged") unchanged += 1;
        else if (result.status === "skipped") skipped += 1;
        else failed += 1;
      }
      maybeCursor = Option.fromNullOr(page.cursor);
    } while (Option.isSome(maybeCursor));
    return { configured: true, created, updated, unchanged, skipped, failed };
  },
});
