import { ConvexError, v, type Infer } from "convex/values";
import { Array as Arr, Option, Result, Schema, Struct, pipe } from "effect";
import { components, internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import { action, internalMutation, internalQuery, mutation, query, type ActionCtx, type DatabaseReader } from "./_generated/server";
import { awaitsTemplate } from "./organizationCreations";
import { snapshotOf } from "./organizationSnapshots";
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
import { documentOf } from "./model/documents";
import { memberOf } from "./model/memberOrganization";
import { optionalField } from "./model/optionalField";
import { billingOf, measuredBilling } from "./model/organizationBilling";
import {
  organizationConnector,
  organizationConnectorGroups,
  readConnectorGroups,
  readConnectors,
  readWorkflowConnections,
  readWorkflowResourceConnections,
} from "./model/organizationConnectors";
import { isTargetOf, utcMonth } from "./model/organizationSnapshot";
import { organizationWorkflows, readWorkflows } from "./model/organizationWorkflows";
import { maySeedAdopt, NOT_THE_OWNER, organizationsOwnedBy, signedInAccount } from "./model/organizationOwner";
import { organizationOfGithubOwner } from "./model/pipelineSessions";
import { platformAdmins } from "./model/platformRole";
import { isPlatformAdmin, refusalOfManagedCreation, reservationOf } from "./model/billing";
import { isRegisteredName } from "./model/registrations";
import { liveSession, notSignedIn } from "./model/sessions";
import { deriveOrgSessionToken } from "./model/orgSessionToken";
import { initializeOwnerMembership, isOwnerOf, membershipIn, NOT_A_MEMBER, organizationNamed, organizationsForMember } from "./model/organizationMembership";
import { workflowCatalog as workflowCatalogAnswer, type PublishedWorkflowMetadata, type WorkflowResourceBinding } from "./model/workflowCatalog";
import {
  ORGANIZATION_REQUIRED_RESOURCES,
  requiredResourceWithName,
  SERVER_DEPLOYING_RESOURCES,
  verifiedRepository,
  verifyRequiredRepository,
} from "./model/requiredResources";

const role = v.union(v.literal("owner"), v.literal("member"));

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
      codeRepositories: v.array(v.object({ owner: v.string(), name: v.string() })),
      convexServer: v.optional(publicConvexServer),
    }),
  ),
  handler: async (ctx, { sessionToken }) => {
    const { accountId } = Option.getOrThrowWith(await liveSession(ctx.db, sessionToken), notSignedIn);
    const organizations = await organizationsForMember(ctx.db, accountId);
    return await Promise.all(
      organizations.map(async (organization) => {
        const repositories = await ctx.db
          .query("codeRepositories")
          .withIndex("by_organization", (q) => q.eq("organizationId", organization._id))
          .collect();
        return {
          name: organization.name,
          codeRepositories: repositories.map(({ owner, name }) => ({ owner, name })),
          ...optionalField("convexServer", Option.map(Option.fromUndefinedOr(organization.convexServer), publicConvexServerOf)),
        };
      }),
    );
  },
});

const nameTaken = (name: string) => new ConvexError(`An organization named ${name} already exists.`);

/**
 * Creates an organization with its Convex server, owned by the signed-in person. They choose the server: `managed`,
 * where Jive creates the server in its own Convex team and pays for it, so only a platform admin, or an account with
 * billing details once they are required, may (`model/billing.ts`), or `selfHosted`, the address and admin key of a
 * Convex backend they run, which any signed-in account may choose. Refuses a
 * name already taken. Managed allocation is fenced by `organizationCreations` before any external create;
 * retries recover only its recorded project. No repository joins it until its owner chooses the resources every
 * organization requires (`chooseRequiredResource`), its infra-as-code repository among them.
 */
export const create = action({
  args: { sessionToken: v.string(), name: v.string(), convexServer: convexServerChoice },
  returns: v.object({ name: v.string(), convexServer: publicConvexServer }),
  handler: async (ctx, { sessionToken, name, convexServer: choice }) => {
    // Before anything is created: a self-hosted row names its creator's server and key, and a managed one costs Jive.
    const caller = await ctx.runQuery(internal.organizations.creator, { sessionToken, name });
    if (caller.status === "notSignedIn") throw notSignedIn();
    const maybeRefusal = choice.hosting === "managed" ? Option.fromNullOr(caller.managedRefusal) : Option.none();
    if (Option.isSome(maybeRefusal)) throw new ConvexError(maybeRefusal.value);
    if (!ORGANIZATION_NAME.test(name)) throw new ConvexError("An organization name is 3 to 64 lowercase letters, digits and inner hyphens.");
    if (isRegisteredName(name)) throw nameTaken(name);
    if (choice.hosting === "managed") {
      return { name, convexServer: await ctx.runAction(internal.organizationCreations.managed, { sessionToken, name }) };
    }
    if (!/^https?:\/\/[^/\s]+/.test(choice.url)) throw new ConvexError("A self-hosted Convex server's address is an http or https URL.");
    if (await ctx.runQuery(internal.organizations.isNameTaken, { name })) throw nameTaken(name);
    const created: ConvexServer = { hosting: "selfHosted", url: choice.url };
    const organizationId = await ctx.runMutation(internal.organizations.insert, {
      name,
      convexServer: created,
      createdByAccountId: caller.accountId,
      sessionToken,
    });
    await ctx.runAction(components.accountKeys.convexServer.save, { organizationId, credential: choice.adminKey });
    return { name, convexServer: publicConvexServerOf(created) };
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
  const chosen = await db
    .query("organizationRequiredResources")
    .withIndex("by_organization_and_name", (q) => q.eq("organizationId", organizationId))
    .collect();
  return deployTargetOf({
    maybeOrganization,
    maybeRepository: Option.fromNullOr(await db.get(codeRepositoryId)),
    maybeBoundRepository: await documentOf(
      db,
      Option.flatMapNullishOr(maybeServer, (server) => server.codeRepositoryId),
    ),
    chosenAsRequired: chosen.some((resource) => SERVER_DEPLOYING_RESOURCES.includes(resource.name) && resource.codeRepositoryId === codeRepositoryId),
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
    const repositories = await ctx.db
      .query("codeRepositories")
      .withIndex("by_organization", (q) => q.eq("organizationId", organizationId))
      .collect();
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
    const maybeRepository = Option.fromNullOr(
      await ctx.db
        .query("codeRepositories")
        .withIndex("by_organization", (q) => q.eq("organizationId", organization._id))
        .first(),
    );
    const { hasToken } = await ctx.runQuery(components.accountKeys.npmConnection.status, { organizationId: organization._id });
    if (Option.isSome(maybeRepository) || hasToken || (await readWorkflowConnections(ctx, organization._id)).length > 0) {
      throw new ConvexError("Remove the organization's repositories and connections first.");
    }
    const memberships = await ctx.db
      .query("organizationMemberships")
      .withIndex("by_organization_and_account", (q) => q.eq("organizationId", organization._id))
      .collect();
    const implementations = await ctx.db
      .query("resourceImplementations")
      .withIndex("by_organization_and_kind", (q) => q.eq("organizationId", organization._id))
      .collect();
    const snapshots = await ctx.db
      .query("organizationSnapshots")
      .withIndex("by_organization", (q) => q.eq("organizationId", organization._id))
      .collect();
    const syncStates = await ctx.db
      .query("orgSessionSyncState")
      .withIndex("by_organization", (q) => q.eq("organizationId", organization._id))
      .take(10);
    const syncOutbox = await ctx.db
      .query("orgSessionSyncOutbox")
      .withIndex("by_organization_and_seq", (q) => q.eq("organizationId", organization._id))
      .take(100);
    const requests = (await ctx.db.query("connectionRequests").collect()).filter((request) => request.organizationId === organization._id);
    for (const row of [...memberships, ...implementations, ...snapshots, ...syncStates, ...syncOutbox, ...requests]) await ctx.db.delete(row._id);
    await ctx.runMutation(components.accountKeys.convexServer.remove, { organizationId: organization._id });
    await ctx.db.delete(organization._id);
  },
});

export const isNameTaken = internalQuery({
  args: { name: v.string() },
  returns: v.boolean(),
  handler: async (ctx, { name }) => Option.isSome(await organizationNamed(ctx.db, name)),
});

/** Records a new organization with its Convex server, owned by its creator, and configures its `convex-deployment` implementation. */
export const insert = internalMutation({
  args: {
    name: v.string(),
    convexServer,
    createdByAccountId: v.id("accounts"),
    sessionToken: v.optional(v.string()),
    bootstrapTemplate: v.optional(v.boolean()),
  },
  returns: v.id("organizations"),
  handler: async (ctx, { name, convexServer, createdByAccountId, ...asked }) => {
    const maybeToken = Option.fromUndefinedOr(asked.sessionToken);
    if (Option.isSome(maybeToken)) {
      const maybeAccount = Option.filter(await signedInAccount(ctx.db, maybeToken.value), ({ _id }) => _id === createdByAccountId);
      const account = Option.getOrThrowWith(maybeAccount, notSignedIn);
      const maybeRefusal = convexServer.hosting === "managed" ? await refusalOfManagedCreation(ctx.db, { account, name }) : Option.none();
      if (Option.isSome(maybeRefusal)) throw new ConvexError(maybeRefusal.value);
    }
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
      if (isThisCreation && (await organizationsOwnedBy(ctx.db, createdByAccountId)).some(({ _id }) => _id === existing._id)) return existing._id;
      throw nameTaken(name);
    }
    const maybeCreator = Option.fromNullOr(await ctx.db.get(createdByAccountId));
    const paidByCreator = convexServer.hosting === "managed" && Option.exists(maybeCreator, (creator) => !isPlatformAdmin(creator));
    const wantsTemplate = Option.contains(Option.fromUndefinedOr(asked.bootstrapTemplate), true) && Option.isSome(maybeToken);
    const maybeAwaiting = Option.filter(
      maybeReservation,
      (reservation) => wantsTemplate && convexServer.hosting === "managed" && awaitsTemplate({ reservation, server: convexServer }),
    );
    const organizationId = await ctx.db.insert("organizations", {
      name,
      convexServer,
      createdByAccountId,
      ownerAccountId: createdByAccountId,
      ...(paidByCreator ? { paidByAccountId: createdByAccountId } : {}),
      ...optionalField("templateBootstrap", Option.as(maybeAwaiting, { status: "queued" as const, url: convexServer.url })),
    });
    if (Option.isSome(maybeAwaiting)) {
      await ctx.db.patch(maybeAwaiting.value._id, { bootstrapQueued: true });
      await ctx.scheduler.runAfter(0, internal.organizationBootstraps.run, { organizationId });
    }
    await initializeOwnerMembership(ctx.db, Option.getOrThrow(Option.fromNullOr(await ctx.db.get(organizationId))));
    await ctx.db.insert("resourceImplementations", { organizationId, kind: "convex-deployment", implementation: CONVEX_DEPLOYMENT_IMPLEMENTATION });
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

/**
 * How many organizations a live account can reach, as numbers only: the deploy prints them, so a deploy that left a
 * registered organization with no owner shows it. `registeredWithOwner` counts `REGISTRATIONS` that exist here and have
 * an owner membership; `withoutOwner` counts every organization that has none, which no account can see.
 */
export const membershipCounts = internalQuery({
  args: {},
  returns: v.object({ organizations: v.number(), withoutOwner: v.number(), registeredWithOwner: v.number() }),
  handler: async (ctx) => {
    const organizations = await ctx.db.query("organizations").collect();
    const owners = new Set(
      (await ctx.db.query("organizationMemberships").collect()).filter(({ role }) => role === "owner").map(({ organizationId }) => organizationId),
    );
    return {
      organizations: organizations.length,
      withoutOwner: organizations.filter(({ _id }) => !owners.has(_id)).length,
      registeredWithOwner: organizations.filter(({ _id, name }) => isRegisteredName(name) && owners.has(_id)).length,
    };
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

/** The resources this organization needs to choose. The organization server lists its own connectors. */
export const requiredResources = query({
  args: namedOrganization,
  returns: v.array(requiredResourceAnswer),
  handler: async (ctx, named) => {
    const { organization } = await readingMember(ctx.db, named);
    if (Option.isNone(managedServerOf(Option.fromUndefinedOr(organization.convexServer)))) return [];
    if (isRegisteredName(organization.name)) return [];
    const recorded = await ctx.db
      .query("organizationRequiredResources")
      .withIndex("by_organization_and_name", (q) => q.eq("organizationId", organization._id))
      .collect();
    return ORGANIZATION_REQUIRED_RESOURCES.map(({ name, provider, type, label }) => ({
      name,
      provider,
      type,
      label,
      chosen: recorded.some((resource) => resource.name === name),
    }));
  },
});

/** Only a current owner can ask Jive to verify a choice, and the deployment must still match at the write. */
export const requiredResourceOwner = internalQuery({
  args: namedOrganization,
  returns: v.union(v.null(), convexServer),
  handler: async (ctx, named) => {
    const { organization, role } = await readingMember(ctx.db, named);
    if (role !== "owner") throw new ConvexError(NOT_THE_OWNER);
    return Option.match(Option.fromUndefinedOr(organization.convexServer), { onNone: () => {}, onSome: (server) => server });
  },
});

const choiceRefused = v.object({ status: v.literal("refused"), reason: v.string() });
const resourceChoice = v.union(v.object({ status: v.literal("recorded"), repository: v.object({ owner: v.string(), name: v.string() }) }), choiceRefused);

/** Records the owner's choice only after verifying it through the organization's own deployment. */
export const chooseRequiredResource = action({
  args: { ...namedOrganization, resource: v.string(), connection: v.string(), instance: v.string() },
  returns: resourceChoice,
  handler: async (ctx, { sessionToken, name, ...choice }): Promise<Infer<typeof resourceChoice>> => {
    const maybeServer: Option.Option<ConvexServer> = Option.fromNullOr(
      await ctx.runQuery(internal.organizations.requiredResourceOwner, { sessionToken, name }),
    );
    if (Option.isNone(maybeServer)) return { status: "refused", reason: "The organization has no Convex server yet." };
    const server = maybeServer.value;
    if (server.hosting !== "managed") return { status: "refused", reason: "A self-hosted server needs independent proof of repository control." };
    const token = await deriveOrgSessionToken(sessionToken, name);
    const answer = await verifyRequiredRepository({ organization: name, server, ownerToken: token, choice });
    if (answer.status === "refused") return answer;
    return await ctx.runMutation(internal.organizations.recordRequiredResource, {
      sessionToken,
      name,
      resource: choice.resource,
      verifiedServer: server,
      repository: answer.repository,
    });
  },
});

export const recordRequiredResource = internalMutation({
  args: {
    ...namedOrganization,
    resource: v.string(),
    verifiedServer: convexServer,
    repository: verifiedRepository,
  },
  returns: resourceChoice,
  handler: async (ctx, input) => {
    const refused = (reason: string) => ({ status: "refused" as const, reason });
    // The session and the owner are decided again here, where the choice is written.
    const { organization, role } = await readingMember(ctx.db, input);
    if (role !== "owner") throw new ConvexError(NOT_THE_OWNER);
    const maybeResource = requiredResourceWithName(input.resource);
    if (Option.isNone(maybeResource)) return refused(`An organization requires no ${input.resource}.`);
    const resource = maybeResource.value;
    // A registered organization's server is deployed by the repository its registration names, and nothing rebinds it.
    if (isRegisteredName(organization.name)) return refused(`${organization.name} is registered with Jive, so its repositories come from its registration.`);
    const { repository } = input;
    const answer = { status: "recorded" as const, repository: { owner: repository.owner, name: repository.name } };
    const maybeRecorded = Option.fromNullOr(
      await ctx.db
        .query("organizationRequiredResources")
        .withIndex("by_organization_and_name", (q) => q.eq("organizationId", organization._id).eq("name", resource.name))
        .unique(),
    );
    if (Option.isSome(maybeRecorded)) {
      const maybeRow = Option.fromNullOr(await ctx.db.get(maybeRecorded.value.codeRepositoryId));
      const isSame = Option.exists(maybeRow, (row) => row.repositoryId === repository.immutableId && row.repositoryOwnerId === repository.ownerImmutableId);
      return isSame ? answer : refused(`${organization.name}'s ${resource.label.toLowerCase()} is already chosen.`);
    }
    const maybeServer = Option.fromUndefinedOr(organization.convexServer);
    if (Option.isNone(maybeServer)) return refused(`${organization.name} has no Convex server yet.`);
    const server = maybeServer.value;
    if (input.verifiedServer.hosting !== "managed" || !isTargetOf(maybeServer, input.verifiedServer))
      return refused("The organization server changed while verifying its repository.");
    const belongsElsewhere = refused(`${repository.owner}/${repository.name} belongs to another organization.`);
    const sameIds = await ctx.db
      .query("codeRepositories")
      .withIndex("by_github_ids", (q) => q.eq("repositoryId", repository.immutableId))
      .collect();
    if (sameIds.some(({ organizationId }) => organizationId !== organization._id)) return belongsElsewhere;
    // Every repository of a GitHub account bound to an organization joins it on its first run, row or not yet.
    if (Option.exists(await organizationOfGithubOwner(ctx.db, repository.ownerImmutableId), ({ _id }) => _id !== organization._id)) return belongsElsewhere;
    const maybeExisting = Arr.findFirst(sameIds, ({ repositoryOwnerId }) => repositoryOwnerId === repository.ownerImmutableId);
    const isDeployedByAnother = Option.exists(
      Option.fromUndefinedOr(server.codeRepositoryId),
      (bound) => !Option.exists(maybeExisting, ({ _id }) => _id === bound),
    );
    if (resource.deploysServer && isDeployedByAnother) return refused(`${organization.name}'s Convex server is already deployed by another repository.`);
    const codeRepositoryId = Option.isSome(maybeExisting)
      ? maybeExisting.value._id
      : await ctx.db.insert("codeRepositories", {
          organizationId: organization._id,
          repositoryId: repository.immutableId,
          repositoryOwnerId: repository.ownerImmutableId,
          owner: repository.owner,
          name: repository.name,
        });
    await ctx.db.insert("organizationRequiredResources", {
      organizationId: organization._id,
      name: resource.name,
      provider: resource.provider,
      type: resource.type,
      codeRepositoryId,
    });
    if (resource.deploysServer) await ctx.db.patch(organization._id, { convexServer: { ...server, codeRepositoryId } });
    return answer;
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

/** A resource a workflow declares, whether a connection here can hold it, and the instance the organization bound to it. */
function catalogResourceOf(resource: WorkflowResource, connections: ReadonlyArray<ResourceConnection>, maybeBound: Option.Option<WorkflowResourceBinding>) {
  const matching = connections.filter(({ types }) => types.some(({ provider, type }) => provider === resource.provider && type === resource.type));
  const maybeBinding = Option.flatMap(maybeBound, ({ connection: connectionId, instance }) =>
    Option.map(
      Arr.findFirst(matching, ({ connection }) => connection === connectionId),
      ({ resources }) => ({
        connectionId,
        resourceId: instance,
        resourceName: Option.match(
          Arr.findFirst(resources, ({ type, id }) => type === resource.type && id === instance),
          { onNone: () => instance, onSome: ({ name }) => name },
        ),
      }),
    ),
  );
  return { ...resource, connectorPresent: matching.length > 0, ...encodeBinding({ binding: maybeBinding }) };
}

/** What a package published, once Jive has read it. */
const publishedBy = (row: Doc<"publicPackageNames">): Option.Option<PublishedWorkflowMetadata> =>
  Option.map(Option.fromUndefinedOr(row.workflowMetadata), ({ value }) => value);
const workflowsPublishedBy = (row: Doc<"publicPackageNames">): ReadonlyArray<Workflow> =>
  Option.match(publishedBy(row), { onNone: () => [], onSome: (metadata) => (metadata.status === "ready" ? metadata.workflows : []) });

/** The resource bindings last read from the organization's current server. */
const bindingsIn = (maybeSnapshot: Option.Option<Doc<"organizationSnapshots">>, organization: Doc<"organizations">): ReadonlyArray<WorkflowResourceBinding> =>
  pipe(
    Option.flatMapNullishOr(maybeSnapshot, (snapshot) => snapshot.workflows),
    Option.filter(({ target }) => isTargetOf(Option.fromUndefinedOr(organization.convexServer), target)),
    Option.flatMap(({ value }) => (value.status === "read" ? Option.fromUndefinedOr(value.resourceBindings) : Option.none())),
    Option.getOrElse(() => []),
  );

/** Public workflow packages, annotated only with the signed-in member's organization data. */
export const workflowCatalog = query({
  args: namedOrganization,
  returns: workflowCatalogAnswer,
  handler: async (ctx, named): Promise<Infer<typeof workflowCatalogAnswer>> => {
    const { organization, role } = await readingMember(ctx.db, named);
    const [packages, maybeSnapshot] = await Promise.all([
      ctx.db
        .query("publicPackageNames")
        .withIndex("by_kind_and_name", (q) => q.eq("kind", "workflow"))
        .collect(),
      snapshotOf(ctx.db, organization._id),
    ]);
    const bindings = bindingsIn(maybeSnapshot, organization);
    const declared = packages.flatMap(workflowsPublishedBy);
    // A name two packages publish says nothing of which one was bound.
    const isPublishedOnce = (name: string) => declared.filter((workflow) => workflow.name === name).length === 1;
    const connections = declared.some(({ resources }) => resources.length > 0) ? await readWorkflowResourceConnections(ctx, organization) : [];
    const boundTo = (workflow: Workflow, resource: WorkflowResource) =>
      !isPublishedOnce(workflow.name)
        ? Option.none()
        : Arr.findFirst(
            bindings,
            (binding) =>
              binding.workflow === workflow.name &&
              binding.resource === resource.name &&
              binding.provider === resource.provider &&
              binding.type === resource.type,
          );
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
            resources: workflow.resources.map((resource) => catalogResourceOf(resource, connections, boundTo(workflow, resource))),
          })),
        };
      }),
    };
  },
});

const memberServerAnswer = v.object({ role, convexServer: v.optional(convexServer) });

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

/**
 * The workflows installed on the organization's server (`model/organizationWorkflows.ts`), for its members. Membership
 * is decided before the server is asked and again after, and a server recorded meanwhile is answered without the old one's.
 * `unreadable` for a self-hosted server, which Jive doesn't ask.
 */
export const workflows = action({
  args: namedOrganization,
  returns: organizationWorkflows,
  handler: async (ctx, named): Promise<Infer<typeof organizationWorkflows>> => {
    const before = await askMemberServer(ctx, named);
    if (Option.isNone(before.maybeServer)) return { status: "read", workflows: [] };
    const maybeReadable = readableServer(before.maybeServer);
    if (Option.isNone(maybeReadable)) return { status: "unreadable" };
    const read = await readWorkflows(maybeReadable.value);
    const after = await askMemberServer(ctx, named);
    return isTargetOf(after.maybeServer, maybeReadable.value) ? read : { status: "unreadable" };
  },
});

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

/** Live membership and the current server binding determine what a subscription can see. */
export const workflowsSnapshot = query({
  args: namedOrganization,
  returns: v.union(v.null(), organizationWorkflows),
  handler: async (ctx, named) => {
    const { organization } = await readingMember(ctx.db, named);
    const maybeServer = Option.fromUndefinedOr(organization.convexServer);
    if (Option.isNone(maybeServer)) return { status: "read" as const, workflows: [] };
    if (Option.isNone(readableServer(maybeServer))) return { status: "unreadable" as const };
    const maybeRead = Option.flatMapNullishOr(await snapshotOf(ctx.db, organization._id), (snapshot) => snapshot.workflows);
    return Option.match(
      Option.filter(maybeRead, ({ target }) => isTargetOf(maybeServer, target)),
      { onNone: () => {}, onSome: ({ value }) => value },
    );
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
    return Option.match(
      Option.filter(maybeRead, ({ target }) => isTargetOf(maybeServer, target)),
      {
        onNone: () => {},
        onSome: ({ month, value }) => (month === utcMonth(Date.now()) ? { hosting: "managed" as const, usage: value } : UNAVAILABLE_USAGE),
      },
    );
  },
});

/** Migrates existing owners once; deleting a membership after this is permanent across deployments. */
export const initializeMemberships = internalMutation({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    for (const organization of await ctx.db.query("organizations").collect()) await initializeOwnerMembership(ctx.db, organization);
  },
});
