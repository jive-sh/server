import { ConvexError, v, type Infer } from "convex/values";
import { Effect, Option } from "effect";
import { makeFunctionReference } from "convex/server";
import { api, components, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { action, internalMutation, internalQuery, mutation, query, type ActionCtx, type DatabaseReader } from "./_generated/server";
import { CONVEX_DEPLOYMENT_IMPLEMENTATION, convexServer, convexServerChoice, ORGANIZATION_NAME, publicConvexServer, publicConvexServerOf, type ConvexServer } from "./model/convexServers";
import { currentMonthUsage, readCurrentMonthUsage, usageReader } from "./model/convexDeploymentUsage";
import { deployTargetOf } from "./model/deployTarget";
import { memberOf } from "./model/memberOrganization";
import { billingOf, measuredBilling } from "./model/organizationBilling";
import { organizationConnector, organizationConnectorGroups, readConnectorGroups, readConnectors, readWorkflowConnections, readWorkflowResourceConnections } from "./model/organizationConnectors";
import { sameSnapshotTarget, utcMonth } from "./model/organizationSnapshot";
import { organizationWorkflows, readWorkflows } from "./model/organizationWorkflows";
import { accountOfSession, maySeedAdopt, NOT_THE_OWNER, organizationsOwnedBy } from "./model/organizationOwner";
import { platformAdmins } from "./model/platformRole";
import { managedRefusalFor } from "./model/billing";
import { REGISTRATIONS } from "./model/registrations";
import { NOT_SIGNED_IN, resolveSession } from "./model/sessions";
import { initializeOwnerMembership, membershipOf, NOT_A_MEMBER, organizationsForMember } from "./model/organizationMembership";
import { workerGrantAuthority } from "./model/workerGrants";
import { DEFAULT_BRANCH_REF } from "./model/connectorPermissions";
import { setupApp, startDevice, pollDevice, retireProofToken } from "./model/githubSetup";
import { openWithDeploymentKey, sealWithDeploymentKey, parseConnectionKey } from "./model/sealing";
import { signWorkerToken } from "./model/workerSigningKey";
import { signOrganizationAccessToken } from "./model/organizationAccessToken";
import { workflowCatalog as workflowCatalogAnswer } from "./model/workflowCatalog";
import { ORGANIZATION_REQUIRED_RESOURCES, requiredResourceNamed, SERVER_DEPLOYING_RESOURCES, verifiedRepository, verifyGitHubAdministrator, verifyRequiredRepository } from "./model/requiredResources";

const workerGrantArgs = {
  organization: v.literal("jive-sh"), purpose: v.union(v.literal("work"), v.literal("intake")),
  sessionToken: v.string(), signedAt: v.number(), signature: v.string(),
};
type GrantAuthority = Awaited<ReturnType<typeof workerGrantAuthority>>;
const checkWorkerGrant = makeFunctionReference<"query", { organization: "jive-sh"; purpose: "work" | "intake"; sessionToken: string; signedAt: number; signature: string }, GrantAuthority>("organizations:workerAuthority");

export const workerAuthority = internalQuery({
  args: workerGrantArgs,
  returns: v.union(v.null(), v.object({
    account: v.id("accounts"), deployment: v.string(), device: v.id("linkedDevices"), deviceName: v.string(),
    organizationId: v.id("organizations"), sessionExpiresAt: v.number(),
  })),
  handler: (ctx, input) => workerGrantAuthority(ctx.db, input),
});

export const workerPublicKeys = internalQuery({
  args: {},
  returns: v.array(v.object({
    alg: v.literal("ES256"), crv: v.literal("P-256"), kid: v.string(), kty: v.literal("EC"),
    use: v.literal("sig"), x: v.string(), y: v.string(),
  })),
  handler: async (ctx) => {
    const organization = await ctx.db.query("organizations").withIndex("by_name", (q) => q.eq("name", "jive-sh")).unique();
    if (organization?.convexServer?.hosting !== "managed") return [];
    const key = await ctx.runQuery(components.accountKeys.workerSigningKeys.active, { organizationId: organization._id });
    return key === null || key.organization !== organization.name ? [] : [key.publicKey];
  },
});

export const workerToken = action({
  args: workerGrantArgs,
  returns: v.object({ deployment: v.string(), token: v.string(), expiresAt: v.number() }),
  handler: async (ctx, input): Promise<{ deployment: string; token: string; expiresAt: number }> => {
    const refused = () => new ConvexError("Worker grant is unavailable.");
    const authority = await ctx.runQuery(checkWorkerGrant, input);
    if (authority === null) throw refused();
    const keyRef = components.accountKeys.workerSigningKeys.active;
    const keyArgs = { organizationId: authority.organizationId };
    const activeKey = await ctx.runQuery(keyRef, keyArgs);
    if (activeKey === null) throw refused();
    const result = await Effect.runPromise(Effect.result(Effect.gen(function* () {
      const sealingKey = yield* parseConnectionKey(process.env.CONNECTION_KEY);
      return yield* signWorkerToken({ ...authority, activeKey, sealingKey, organization: input.organization, purpose: input.purpose, now: Date.now() });
    })));
    if (result._tag === "Failure") throw refused();
    const latest = await ctx.runQuery(checkWorkerGrant, input);
    const latestKey = await ctx.runQuery(keyRef, keyArgs);
    if (latest === null || latest.account !== authority.account || latest.device !== authority.device
      || latest.organizationId !== authority.organizationId || latest.deployment !== authority.deployment
      || result.success.expiresAt > latest.sessionExpiresAt
      || latestKey?.keyId !== activeKey.keyId || latestKey.sealed !== activeKey.sealed) throw refused();
    return { deployment: authority.deployment, ...result.success };
  },
});

const accessTokenArgs = { sessionToken: v.string(), organization: v.string(), deviceBound: v.optional(v.literal(true)) };
const accessTokenAuthorityAnswer = v.object({
  organizationId: v.id("organizations"), account: v.id("accounts"),
  role: v.union(v.literal("owner"), v.literal("member")), sessionExpiresAt: v.number(),
  device: v.optional(v.object({ id: v.id("linkedDevices"), name: v.string(), publicKey: v.string() })),
  workerDeployment: v.optional(v.string()),
});

/** The caller's live session and their membership in the organization now; refuses as `memberOf` does. */
export const accessTokenAuthority = internalQuery({
  args: accessTokenArgs,
  returns: accessTokenAuthorityAnswer,
  handler: async (ctx, { sessionToken, organization: name, deviceBound }) => {
    const session = await resolveSession(ctx.db, sessionToken);
    if (session === null) throw new ConvexError(NOT_SIGNED_IN);
    const { account, organization, role } = await memberOf(ctx.db, { session, name });
    const membership = { organizationId: organization._id, account: account._id, role, sessionExpiresAt: session.expiresAt };
    if (!deviceBound) return membership;
    const device = session.deviceId === undefined ? null : await ctx.db.get(session.deviceId);
    if (device === null || device.kind !== "computer" || device.accountId !== account._id || !device.publicKey ||
      (device.signedOutAt !== undefined && device.signedOutAt >= session.createdAt)) {
      throw new ConvexError("This session has no active linked computer key.");
    }
    const deployment = organization.convexServer;
    if (deployment?.hosting !== "managed" || !/^https:\/\/[a-z0-9-]+\.convex\.cloud$/.test(deployment.url)) {
      throw new ConvexError("This organization has no managed worker deployment.");
    }
    return {
      ...membership, device: { id: device._id, name: device.nickname ?? device.osName ?? "Computer", publicKey: device.publicKey },
      workerDeployment: deployment.url,
    };
  },
});

/**
 * A token for the organization's own Convex server (`model/organizationAccessToken.ts`), for a member with a live session:
 * it names their account, the organization and their role now, and lasts ten minutes or until the session ends, if sooner.
 * It is signed with Jive's one access token key, created on the first request by a member, never with a worker key.
 * The membership and key are read again after signing, so a removal, role change or new key meanwhile refuses.
 */
export const accessToken = action({
  args: accessTokenArgs,
  returns: v.object({ token: v.string(), expiresAt: v.number(), workerDeployment: v.optional(v.string()) }),
  handler: async (ctx, input): Promise<{ token: string; expiresAt: number; workerDeployment?: string }> => {
    const unavailable = () => new ConvexError("This organization's server can't be reached with Jive yet.");
    const authority: Infer<typeof accessTokenAuthorityAnswer> = await ctx.runQuery(internal.organizations.accessTokenAuthority, input);
    const signingKey = await ctx.runAction(components.accountKeys.accessTokenSigningKey.ensure, {}).catch(() => null);
    if (signingKey === null) throw unavailable();
    const result = await Effect.runPromise(Effect.result(Effect.gen(function* () {
      const sealingKey = yield* parseConnectionKey(process.env.CONNECTION_KEY);
      return yield* signOrganizationAccessToken({ ...authority, signingKey, sealingKey, organization: input.organization, now: Date.now() });
    })));
    if (result._tag === "Failure") throw unavailable();
    const latest: Infer<typeof accessTokenAuthorityAnswer> = await ctx.runQuery(internal.organizations.accessTokenAuthority, input);
    const latestKey = await ctx.runQuery(components.accountKeys.accessTokenSigningKey.active, {});
    if (latest.account !== authority.account || latest.organizationId !== authority.organizationId || latest.role !== authority.role
      || result.success.expiresAt > latest.sessionExpiresAt
      || latest.device?.id !== authority.device?.id || latest.device?.name !== authority.device?.name
      || latest.device?.publicKey !== authority.device?.publicKey
      || latest.workerDeployment !== authority.workerDeployment
      || latestKey?.keyId !== signingKey.keyId || latestKey.sealed !== signingKey.sealed) throw unavailable();
    return { ...result.success, ...(authority.workerDeployment === undefined ? {} : { workerDeployment: authority.workerDeployment }) };
  },
});

/**
 * The organizations this account belongs to, from explicit membership rows: each
 * organization's name, the code repositories registered to it, and its Convex server (`model/convexServers.ts`) once
 * it has one. Organizations come from `create`, from `model/registrations.ts`, which is public in this repository, or
 * from a deployment admin's `seed:*` run.
 */

export const list = query({
  args: { sessionToken: v.string() },
  returns: v.array(v.object({
    name: v.string(),
    codeRepositories: v.array(v.object({ owner: v.string(), name: v.string() })),
    convexServer: v.optional(publicConvexServer),
  })),
  handler: async (ctx, { sessionToken }) => {
    const session = await resolveSession(ctx.db, sessionToken);
    if (session === null) throw new ConvexError(NOT_SIGNED_IN);
    const organizations = await organizationsForMember(ctx.db, session.accountId);
    return await Promise.all(organizations.map(async (organization) => {
      const repositories = await ctx.db.query("codeRepositories").withIndex("by_organization", (q) => q.eq("organizationId", organization._id)).collect();
      return {
        name: organization.name,
        codeRepositories: repositories.map(({ owner, name }) => ({ owner, name })),
        ...(organization.convexServer === undefined ? {} : { convexServer: publicConvexServerOf(organization.convexServer) }),
      };
    }));
  },
});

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
    if (caller.status === "notSignedIn") throw new ConvexError(NOT_SIGNED_IN);
    if (choice.hosting === "managed" && caller.managedRefusal !== null) throw new ConvexError(caller.managedRefusal);
    if (!ORGANIZATION_NAME.test(name)) throw new ConvexError("An organization name is 3 to 64 lowercase letters, digits and inner hyphens.");
    if (REGISTRATIONS.some(registration => registration.organizationName === name)) throw new ConvexError(`An organization named ${name} already exists.`);
    if (choice.hosting === "selfHosted" && !/^https?:\/\/[^/\s]+/.test(choice.url)) {
      throw new ConvexError("A self-hosted Convex server's address is an http or https URL.");
    }
    if (choice.hosting === "managed") {
      return { name, convexServer: await ctx.runAction(internal.organizationCreations.managed, { sessionToken, name }) };
    }
    if (await ctx.runQuery(internal.organizations.isNameTaken, { name })) throw new ConvexError(`An organization named ${name} already exists.`);
    const created: ConvexServer = { hosting: "selfHosted", url: choice.url };
    const organizationId = await ctx.runMutation(internal.organizations.insert, { name, convexServer: created, createdByAccountId: caller.accountId, sessionToken });
    if (choice.hosting === "selfHosted") await ctx.runAction(components.accountKeys.convexServer.save, { organizationId, credential: choice.adminKey });
    return { name, convexServer: publicConvexServerOf(created) };
  },
});

const deployTargetAnswer = v.union(
  v.object({ status: v.literal("allowed"), convexServer, mayManageEnvironment: v.boolean() }),
  v.object({ status: v.literal("refused"), reason: v.string() }),
);

/** The server and the repository that would deploy to it, and, when a person asks, their account. */
const deployTargetArgs = { organizationId: v.id("organizations"), codeRepositoryId: v.id("codeRepositories"), askedByAccountId: v.optional(v.id("accounts")) };

async function readDeployTarget(db: DatabaseReader, target: {
  readonly organizationId: Id<"organizations">;
  readonly codeRepositoryId: Id<"codeRepositories">;
  readonly askedByAccountId?: Id<"accounts"> | undefined;
}) {
  const organization = await db.get(target.organizationId);
  if (target.askedByAccountId !== undefined && (await membershipOf(db, target.organizationId, target.askedByAccountId))?.role !== "owner") {
    return { status: "refused" as const, reason: NOT_A_MEMBER };
  }
  const bound = organization?.convexServer?.codeRepositoryId;
  const chosen = await db.query("organizationRequiredResources").withIndex("by_organization_and_name", (q) => q.eq("organizationId", target.organizationId)).collect();
  return deployTargetOf({
    organization,
    repository: await db.get(target.codeRepositoryId),
    boundRepository: bound === undefined ? null : await db.get(bound),
    chosenAsRequired: chosen.some(({ name, codeRepositoryId }) => SERVER_DEPLOYING_RESOURCES.includes(name) && codeRepositoryId === target.codeRepositoryId),
  });
}

/** Whether this repository's pipeline may be provisioned to deploy to the organization's server (`model/deployTarget.ts`). Writes nothing. */
export const deployTarget = internalQuery({
  args: deployTargetArgs,
  returns: deployTargetAnswer,
  handler: (ctx, target) => readDeployTarget(ctx.db, target),
});

/** Decides the same again, then binds the server to the repository: one mutation, so two first deploys can't both bind it. */
export const bindConvexServer = internalMutation({
  args: deployTargetArgs,
  returns: deployTargetAnswer,
  handler: async (ctx, target) => {
    const decided = await readDeployTarget(ctx.db, target);
    if (decided.status === "refused") return decided;
    const server = { ...decided.convexServer, codeRepositoryId: target.codeRepositoryId };
    if (decided.convexServer.codeRepositoryId === undefined) await ctx.db.patch(target.organizationId, { convexServer: server });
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
    const organization = await ctx.db.get(organizationId);
    if (organization === null || organization.convexServer === undefined) return null;
    const repositories = await ctx.db.query("codeRepositories").withIndex("by_organization", (q) => q.eq("organizationId", organizationId)).collect();
    const registered = repositories.find(({ repositoryId }) => repositoryId === githubRepositoryId);
    const bound = organization.convexServer.codeRepositoryId;
    const boundRepository = bound === undefined ? null : await ctx.db.get(bound);
    if (bound !== undefined && (boundRepository?.repositoryId !== githubRepositoryId || boundRepository.organizationId !== organizationId)) {
      throw new Error(`the Convex server of ${organization.name} is bound to a repository other than the one its registration names`);
    }
    if (bound === undefined && registered !== undefined) {
      await ctx.db.patch(organizationId, { convexServer: { ...organization.convexServer, codeRepositoryId: registered._id } });
    }
    return null;
  },
});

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
    const account = await accountOfSession(ctx.db, sessionToken);
    if (account === null) return { status: "notSignedIn" as const };
    return { status: "signedIn" as const, accountId: account._id, managedRefusal: await managedRefusalFor(ctx.db, { account, name }) };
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
    const account = await accountOfSession(ctx.db, sessionToken);
    if (account === null) return { status: "notSignedIn" as const };
    const owned = await organizationsOwnedBy(ctx.db, account._id);
    if (owned.length === 0) return { status: "ownsNone" as const };
    const managed = owned.flatMap(({ name, convexServer }) => convexServer !== undefined && convexServer.hosting === "managed" && convexServer.team === team ? [{ name, url: convexServer.url }] : []);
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
    if (!REGISTRATIONS.some((registration) => registration.organizationName === organizationName)) {
      throw new Error(`${organizationName} is not a registered organization, so a deploy records no owner on it`);
    }
    const organization = await ctx.db.query("organizations").withIndex("by_name", (q) => q.eq("name", organizationName)).unique();
    if (organization === null || organization.ownerAccountId !== undefined) return false;
    if (!maySeedAdopt(organization)) throw new Error(`the organization ${organizationName} was created by a person, so a deploy records no owner on it`);
    const admins = await platformAdmins(ctx.db);
    if (admins.length > 1) throw new Error(`${admins.length} accounts hold the admin platform role, so a deploy can't tell which owns ${organizationName}`);
    const account = admins[0];
    if (account === undefined) return false;
    await ctx.db.patch(organization._id, { ownerAccountId: account._id });
    await initializeOwnerMembership(ctx.db, (await ctx.db.get(organization._id))!);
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
    const { organization, role } = await memberOf(ctx.db, { session: await resolveSession(ctx.db, sessionToken), name });
    if (role !== "owner") throw new ConvexError(NOT_THE_OWNER);
    if (organization.convexServer?.hosting !== "selfHosted") throw new ConvexError("Only a self-hosted organization can be removed.");
    const repositories = await ctx.db.query("codeRepositories").withIndex("by_organization", (q) => q.eq("organizationId", organization._id)).first();
    const { hasToken } = await ctx.runQuery(components.accountKeys.npmConnection.status, { organizationId: organization._id });
    if (repositories !== null || hasToken || (await readWorkflowConnections(ctx, organization._id)).length > 0) {
      throw new ConvexError("Remove the organization's repositories and connections first.");
    }
    const memberships = await ctx.db.query("organizationMemberships").withIndex("by_organization_and_account", (q) => q.eq("organizationId", organization._id)).collect();
    const implementations = await ctx.db.query("resourceImplementations").withIndex("by_organization_and_kind", (q) => q.eq("organizationId", organization._id)).collect();
    const snapshots = await ctx.db.query("organizationSnapshots").withIndex("by_organization", (q) => q.eq("organizationId", organization._id)).collect();
    const requests = (await ctx.db.query("connectionRequests").collect()).filter((request) => request.organizationId === organization._id);
    const proof = await ctx.db.query("selfHostedRepositoryProofs").withIndex("by_organization", q => q.eq("organizationId", organization._id)).unique();
    if (proof) await ctx.db.delete(proof._id);
    for (const row of [...memberships, ...implementations, ...snapshots, ...requests]) await ctx.db.delete(row._id);
    await ctx.runMutation(components.accountKeys.convexServer.remove, { organizationId: organization._id });
    await ctx.db.delete(organization._id);
    return null;
  },
});

export const isNameTaken = internalQuery({
  args: { name: v.string() },
  returns: v.boolean(),
  handler: async (ctx, { name }) => await ctx.db.query("organizations").withIndex("by_name", (q) => q.eq("name", name)).unique() !== null,
});

/** Records a new organization with its Convex server, owned by its creator, and configures its `convex-deployment` implementation. */
export const insert = internalMutation({
  args: { name: v.string(), convexServer, createdByAccountId: v.id("accounts"), sessionToken: v.optional(v.string()), bootstrapTemplate: v.optional(v.boolean()) },
  returns: v.id("organizations"),
  handler: async (ctx, { name, convexServer, createdByAccountId, sessionToken, bootstrapTemplate }) => {
    if (sessionToken !== undefined) {
      const account = await accountOfSession(ctx.db, sessionToken);
      if (account === null || account._id !== createdByAccountId) throw new ConvexError(NOT_SIGNED_IN);
      const refusal = convexServer.hosting === "managed" ? await managedRefusalFor(ctx.db, { account, name }) : null;
      if (refusal !== null) throw new ConvexError(refusal);
    }
    const reservation = await ctx.db.query("organizationCreations").withIndex("by_name", q => q.eq("name", name)).unique();
    if (reservation !== null && (convexServer.hosting !== "managed" || reservation.accountId !== createdByAccountId || sessionToken === undefined)) {
      throw new ConvexError("The organization name is reserved for managed creation.");
    }
    const existing = await ctx.db.query("organizations").withIndex("by_name", (q) => q.eq("name", name)).unique();
    if (existing !== null) {
      if (reservation !== null && existing.createdByAccountId === createdByAccountId && existing.convexServer?.url === convexServer.url && existing.convexServer.hosting === convexServer.hosting && (await organizationsOwnedBy(ctx.db, createdByAccountId)).some(row => row._id === existing._id)) return existing._id;
      throw new ConvexError(`An organization named ${name} already exists.`);
    }
    const creator = await ctx.db.get(createdByAccountId);
    const paidByCreator = convexServer.hosting === "managed" && creator !== null && creator.platformRole !== "admin";
    const templateBootstrap = bootstrapTemplate && sessionToken !== undefined && convexServer.hosting === "managed" &&
      reservation?.project?.slug === name && reservation.project.team === convexServer.team && !reservation.bootstrapQueued
      ? { status: "queued" as const, url: convexServer.url }
      : undefined;
    const organizationId = await ctx.db.insert("organizations", {
      selfHostedRepositoryProofRequired: convexServer.hosting === "selfHosted" ? true : undefined,
      name, convexServer, createdByAccountId, ownerAccountId: createdByAccountId, ...(paidByCreator ? { paidByAccountId: createdByAccountId } : {}),
      templateBootstrap,
    });
    if (templateBootstrap?.status === "queued" && reservation !== null) {
      await ctx.db.patch(reservation._id, { bootstrapQueued: true });
      await ctx.scheduler.runAfter(0, internal.organizationBootstraps.run, { organizationId });
    }
    await initializeOwnerMembership(ctx.db, (await ctx.db.get(organizationId))!);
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
    return null;
  },
});

/** The organization's name and Convex server, for `provision`. */
export const convexServerOf = internalQuery({
  args: { organizationId: v.id("organizations") },
  returns: v.union(v.null(), v.object({ name: v.string(), convexServer: v.optional(convexServer) })),
  handler: async (ctx, { organizationId }) => {
    const organization = await ctx.db.get(organizationId);
    if (organization === null) return null;
    return { name: organization.name, ...(organization.convexServer === undefined ? {} : { convexServer: organization.convexServer }) };
  },
});

/**
 * A member's organization's recorded server address. Missing, nonmember and unauthenticated reads all return null.
 * Build planning uses its separately verified, repository-scoped CI route.
 */
export const convexServerUrl = query({
  args: { name: v.string(), sessionToken: v.optional(v.string()) },
  returns: v.union(v.null(), v.string()),
  handler: async (ctx, { name, sessionToken }) => {
    const session = sessionToken === undefined ? null : await resolveSession(ctx.db, sessionToken);
    if (session === null) return null;
    const organization = await ctx.db.query("organizations").withIndex("by_name", (q) => q.eq("name", name)).unique();
    if (organization === null || await membershipOf(ctx.db, organization._id, session.accountId) === null) return null;
    return organization?.convexServer?.url ?? null;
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
  returns: v.array(v.object({
    name: v.string(),
    usage: v.union(
      v.object({ status: v.literal("measured"), seedStatus: currentMonthUsage.fields.seedStatus, metrics: currentMonthUsage.fields.metrics }),
      v.object({ status: v.literal("unavailable"), reason: v.string() }),
    ),
  })),
  handler: async (ctx, { sessionToken }) => {
    const token = process.env.CONVEX_TEAM_ACCESS_TOKEN;
    const team = Number(process.env.CONVEX_TEAM_ID);
    const caller = await ctx.runQuery(internal.organizations.ownedManagedServers, { sessionToken, team });
    if (caller.status === "notSignedIn") throw new ConvexError(NOT_SIGNED_IN);
    if (caller.status === "ownsNone") throw new ConvexError(NOT_THE_OWNER);
    if (token === undefined || token.trim() === "" || !Number.isInteger(team) || team <= 0) {
      throw new ConvexError("This Jive server has no Convex team to read usage from.");
    }
    const result = await Promise.all(caller.managed.map(async ({ name, url }) => {
      try {
        return { name, usage: { status: "measured" as const, ...await readCurrentMonthUsage({ deploymentUrl: url, token: token.trim() }) } };
      } catch {
        return { name, usage: { status: "unavailable" as const, reason: "Its Convex deployment did not report its usage." } };
      }
    }));
    const current = await ctx.runQuery(internal.organizations.ownedManagedServers, { sessionToken, team });
    if (current.status === "notSignedIn") throw new ConvexError(NOT_SIGNED_IN);
    if (current.status !== "owner") throw new ConvexError(NOT_A_MEMBER);
    return result.filter(({ name }) => current.managed.some((server) => server.name === name && caller.managed.some((previous) => previous.name === name && previous.url === server.url)));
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
    const owners = new Set((await ctx.db.query("organizationMemberships").collect()).filter(({ role }) => role === "owner").map(({ organizationId }) => organizationId));
    const registered = new Set(REGISTRATIONS.map(({ organizationName }) => organizationName));
    return {
      organizations: organizations.length,
      withoutOwner: organizations.filter(({ _id }) => !owners.has(_id)).length,
      registeredWithOwner: organizations.filter(({ _id, name }) => registered.has(name) && owners.has(_id)).length,
    };
  },
});

const namedOrganization = { sessionToken: v.string(), name: v.string() };

/** What an organization is connected to and can be, with the resources under each (`model/organizationConnectors.ts`), for its members. */
export const connectors = query({
  args: namedOrganization,
  returns: v.array(organizationConnector),
  handler: async (ctx, named) => readConnectors(ctx, (await memberOf(ctx.db, { session: await resolveSession(ctx.db, named.sessionToken), name: named.name })).organization),
});

/** Categories, installed connectors and attached accounts for a member of the organization. */
export const connectorGroups = query({
  args: namedOrganization,
  returns: organizationConnectorGroups,
  handler: async (ctx, named) => {
    const { organization, role } = await memberOf(ctx.db, { session: await resolveSession(ctx.db, named.sessionToken), name: named.name });
    return await readConnectorGroups(ctx, organization, role === "owner");
  },
});

const requiredResourceAnswer = v.object({
  name: v.string(), provider: v.string(), type: v.string(), label: v.string(),
  chosen: v.boolean(),
});

/** The resources this organization needs to choose. The organization server lists its own connectors. */
export const requiredResources = query({
  args: namedOrganization,
  returns: v.array(requiredResourceAnswer),
  handler: async (ctx, named) => {
    const { organization } = await memberOf(ctx.db, { session: await resolveSession(ctx.db, named.sessionToken), name: named.name });
    if (!organization.convexServer || (organization.convexServer.hosting === "selfHosted" && !organization.selfHostedRepositoryProofRequired)) return [];
    if (REGISTRATIONS.some(({ organizationName }) => organizationName === organization.name)) return [];
    const recorded = await ctx.db.query("organizationRequiredResources").withIndex("by_organization_and_name", (q) => q.eq("organizationId", organization._id)).collect();
    return ORGANIZATION_REQUIRED_RESOURCES.map(({ name, provider, type, label }) =>
      ({ name, provider, type, label, chosen: recorded.some((resource) => resource.name === name) }));
  },
});

/** Only a current owner can ask Jive to verify a choice, and the deployment must still match at the write. */
export const requiredResourceOwner = internalQuery({
  args: namedOrganization,
  returns: v.union(v.null(), convexServer),
  handler: async (ctx, named) => {
    const { organization, role } = await memberOf(ctx.db, { session: await resolveSession(ctx.db, named.sessionToken), name: named.name });
    if (role !== "owner") throw new ConvexError(NOT_THE_OWNER);
    return organization.convexServer ?? null;
  },
});

const choiceRefused = v.object({ status: v.literal("refused"), reason: v.string() });
type ResourceChoice = { status: "recorded"; repository: { owner: string; name: string } } | Infer<typeof choiceRefused>;

/** Records the owner's choice only after verifying it through the organization's own deployment. */
export const chooseRequiredResource = action({
  args: { ...namedOrganization, resource: v.string(), connection: v.string(), instance: v.string() },
  returns: v.union(v.object({ status: v.literal("recorded"), repository: v.object({ owner: v.string(), name: v.string() }) }), choiceRefused),
  handler: async (ctx, { sessionToken, name, ...choice }): Promise<ResourceChoice> => {
    const server: ConvexServer | null = await ctx.runQuery(internal.organizations.requiredResourceOwner, { sessionToken, name });
    if (server === null) return { status: "refused", reason: "The organization has no Convex server yet." };
    if (server.hosting !== "managed") return { status: "refused", reason: "A self-hosted server needs independent proof of repository control." };
    const { token }: { token: string } = await ctx.runAction(api.organizations.accessToken, { sessionToken, organization: name });
    const answer = await verifyRequiredRepository({ organization: name, server, ownerToken: token, choice });
    if (answer.status === "refused") return answer;
    return await ctx.runMutation(internal.organizations.recordRequiredResource, {
      sessionToken, name, resource: choice.resource, verifiedServer: server, repository: answer.repository,
    });
  },
});

const selfHostedProofArgs = { ...namedOrganization, resource: v.string(), owner: v.string(), repository: v.string() };
const proofProviderUnavailable = () => ({
  status: "refused" as const, reason: "Repository confirmation needs a configured GitHub App with read-only repository metadata access.",
});

type StartProofAnswer = Infer<typeof choiceRefused> | { status: "started"; proofId: Id<"selfHostedRepositoryProofs">; verificationUrl: string; userCode: string; expiresAt: number; intervalMs: number };
const setupRefused = () => ({ status: "refused" as const, reason: "Repository confirmation could not be completed. Start setup again." });

/** Start a device approval with the dedicated metadata-only app after reserving the owner and target. */
export const startSelfHostedRepositoryProof = action({
  args: selfHostedProofArgs,
  returns: v.union(choiceRefused, v.object({
    status: v.literal("started"), proofId: v.id("selfHostedRepositoryProofs"), verificationUrl: v.string(),
    userCode: v.string(), expiresAt: v.number(), intervalMs: v.number(),
  })),
  handler: async (ctx, args): Promise<StartProofAnswer> => {
    const { sessionToken, name } = args;
    const server = await ctx.runQuery(internal.organizations.requiredResourceOwner, { sessionToken, name });
    if (server?.hosting !== "selfHosted") return { status: "refused", reason: "This organization has no self-hosted target." };
    const app = setupApp();
    if (!app) return proofProviderUnavailable();
    const { proofId } = await ctx.runMutation(internal.organizations.reserveSelfHostedRepositoryProof, args);
    try {
      const { deviceCode, ...grant } = await startDevice(app.id);
      const device = await Effect.runPromise(sealWithDeploymentKey(deviceCode));
      const attached = await ctx.runMutation(internal.organizations.attachSetupDevice, {
        sessionToken, proofId, device: { ...device, clientId: app.id }, expiresAt: grant.expiresAt, intervalMs: grant.intervalMs,
      });
      if (attached) return { status: "started", proofId, ...grant, expiresAt: attached };
    } catch { /* provider and credential errors must never cross the action boundary */ }
    return setupRefused();
  },
});

const pollProofArgs = { sessionToken: v.string(), proofId: v.id("selfHostedRepositoryProofs") };

/** Check the initiating owner, session and target before any provider exchange. */
async function pendingProof(db: DatabaseReader, sessionToken: string, proofId: Id<"selfHostedRepositoryProofs">) {
  const session = await resolveSession(db, sessionToken);
  if (!session) throw new ConvexError(NOT_SIGNED_IN);
  const proof = await db.get(proofId);
  if (!proof || proof.sessionId !== session._id || proof.accountId !== session.accountId || proof.expiresAt <= Date.now()) return null;
  const organization = await db.get(proof.organizationId);
  if (!organization?.selfHostedRepositoryProofRequired || organization.convexServer?.hosting !== "selfHosted" || organization.convexServer.url !== proof.url ||
      organization.convexServer.codeRepositoryId !== proof.boundRepository || REGISTRATIONS.some(r => r.organizationName === organization.name)) return null;
  const { role } = await memberOf(db, { session, name: organization.name });
  if (role !== "owner") throw new ConvexError(NOT_THE_OWNER);
  return { proof, name: organization.name };
}

export const attachSetupDevice = internalMutation({
  args: { ...pollProofArgs, expiresAt: v.number(), intervalMs: v.number(),
    device: v.object({ sealed: v.string(), keyVersion: v.number(), clientId: v.string() }) },
  handler: async ({ db }, { sessionToken, proofId, intervalMs, expiresAt, device }) => {
    const current = await pendingProof(db, sessionToken, proofId);
    if (!current || current.proof.device) return null;
    expiresAt = Math.min(expiresAt, current.proof.expiresAt);
    await db.patch(proofId, { device, expiresAt, intervalMs, nextPoll: Date.now() + intervalMs });
    return expiresAt;
  },
});

export const claimSetupPoll = internalMutation({
  args: pollProofArgs,
  handler: async ({ db }, { sessionToken, proofId }) => {
    const current = await pendingProof(db, sessionToken, proofId);
    if (!current?.proof.device || !current.proof.intervalMs) return { status: "refused" as const };
    const { proof, name } = current;
    const intervalMs = current.proof.intervalMs;
    if (proof.polling || Date.now() < (proof.nextPoll ?? 0)) return { status: "pending" as const, intervalMs };
    await db.patch(proofId, { polling: true });
    return { status: "claimed" as const, intervalMs, device: current.proof.device, name, resource: proof.resource,
      url: proof.url, owner: proof.owner, repository: proof.repository };
  },
});

export const finishSetupPoll = internalMutation({
  args: { proofId: v.id("selfHostedRepositoryProofs"), retryInterval: v.optional(v.number()) },
  handler: async ({ db }, { proofId, retryInterval }) => {
    const proof = await db.get(proofId);
    if (!proof?.polling) return;
    if (retryInterval === undefined) await db.delete(proofId);
    else await db.patch(proofId, { polling: false, intervalMs: retryInterval, nextPoll: Date.now() + retryInterval });
  },
});

export const pollSelfHostedRepositoryProof = action({
  args: pollProofArgs,
  returns: v.union(choiceRefused, v.object({ status: v.literal("pending"), intervalMs: v.number() }),
    v.object({ status: v.literal("recorded"), repository: v.object({ owner: v.string(), name: v.string() }) })),
  handler: async (ctx, args): Promise<ResourceChoice | { status: "pending"; intervalMs: number }> => {
    const claim = await ctx.runMutation(internal.organizations.claimSetupPoll, args);
    if (claim.status === "pending") return { status: "pending", intervalMs: claim.intervalMs };
    if (claim.status !== "claimed") return setupRefused();
    const app = setupApp();
    try {
      if (!app || app.id !== claim.device.clientId) throw new Error("Setup app changed.");
      const code = await Effect.runPromise(openWithDeploymentKey(claim.device));
      const result = await pollDevice(app.id, code);
      if (result.status === "pending") {
        const intervalMs = claim.intervalMs + (result.slow ? 5000 : 0);
        await ctx.runMutation(internal.organizations.finishSetupPoll, { proofId: args.proofId, retryInterval: intervalMs });
        return { status: "pending", intervalMs };
      }
      if (result.status === "approved") {
        let answer;
        try {
          if (!result.expiring) throw new Error("An expiring proof token is required.");
          answer = await verifyGitHubAdministrator(result.token, claim);
        } finally {
          if (!await retireProofToken(app, result.token)) throw new Error("Proof token retirement failed.");
        }
        if (answer.status === "verified") {
          return await ctx.runMutation(internal.organizations.recordRequiredResource, {
            sessionToken: args.sessionToken, name: claim.name, resource: claim.resource,
            verifiedServer: { hosting: "selfHosted", url: claim.url }, repository: answer.repository,
            githubProof: { proofId: args.proofId, ...answer.evidence },
          });
        }
      }
    } catch { /* Do not surface provider responses or credentials. */ }
    await ctx.runMutation(internal.organizations.finishSetupPoll, { proofId: args.proofId });
    return setupRefused();
  },
});

/** Reserve an expiring proof for a trusted GitHub adapter. Only the proof id may cross its public boundary. */
export const reserveSelfHostedRepositoryProof = internalMutation({
  args: selfHostedProofArgs,
  handler: async (ctx, input) => {
    const session = await resolveSession(ctx.db, input.sessionToken);
    const { organization, role } = await memberOf(ctx.db, { session, name: input.name });
    if (!session || role !== "owner") throw new ConvexError(NOT_THE_OWNER);
    if (!organization.selfHostedRepositoryProofRequired || organization.convexServer?.hosting !== "selfHosted" || !requiredResourceNamed(input.resource) ||
        REGISTRATIONS.some(r => r.organizationName === organization.name)) throw new ConvexError("Repository setup is unavailable.");
    if (!/^[a-z0-9-]{1,39}$/i.test(input.owner) || !/^[a-z0-9_.-]{1,100}$/i.test(input.repository) ||
        [".", ".."].includes(input.repository)) throw new ConvexError("Invalid GitHub repository.");
    const previous = await ctx.db.query("selfHostedRepositoryProofs").withIndex("by_organization", q => q.eq("organizationId", organization._id)).unique();
    if (previous) await ctx.db.delete(previous._id);
    const expiresAt = Date.now() + 15 * 60_000;
    const proofId = await ctx.db.insert("selfHostedRepositoryProofs", {
      organizationId: organization._id, sessionId: session._id, accountId: session.accountId,
      boundRepository: organization.convexServer.codeRepositoryId, url: organization.convexServer.url, owner: input.owner, repository: input.repository, resource: input.resource, expiresAt,
    });
    return { proofId, expiresAt };
  },
});

export const recordRequiredResource = internalMutation({
  args: {
    ...namedOrganization, resource: v.string(), verifiedServer: convexServer, repository: verifiedRepository,
    githubProof: v.optional(v.object({
      proofId: v.id("selfHostedRepositoryProofs"), defaultBranch: v.string(),
      authenticatedUserId: v.string(), collaboratorUserId: v.string(), permission: v.string(),
    })),
  },
  returns: v.union(v.object({ status: v.literal("recorded"), repository: v.object({ owner: v.string(), name: v.string() }) }), choiceRefused),
  handler: async (ctx, input) => {
    const refused = (reason: string) => ({ status: "refused" as const, reason });
    // The session and the owner are decided again here, where the choice is written.
    const { organization, role } = await memberOf(ctx.db, { session: await resolveSession(ctx.db, input.sessionToken), name: input.name });
    if (role !== "owner") throw new ConvexError(NOT_THE_OWNER);
    const resource = requiredResourceNamed(input.resource);
    if (resource === undefined) return refused(`An organization requires no ${input.resource}.`);
    // A registered organization's server is deployed by the repository its registration names, and nothing rebinds it.
    if (REGISTRATIONS.some(({ organizationName }) => organizationName === organization.name)) {
      return refused(`${organization.name} is registered with Jive, so its repositories come from its registration.`);
    }
    const { repository } = input;
    const answer = { status: "recorded" as const, repository: { owner: repository.owner, name: repository.name } };
    if (input.githubProof) {
      const proof = await ctx.db.get(input.githubProof.proofId);
      const session = await resolveSession(ctx.db, input.sessionToken);
      if (!organization.selfHostedRepositoryProofRequired || !proof || !session || session._id !== proof.sessionId || session.accountId !== proof.accountId ||
          proof.organizationId !== organization._id || proof.resource !== resource.name ||
          organization.convexServer?.hosting !== "selfHosted" || organization.convexServer.url !== proof.url || organization.convexServer.codeRepositoryId !== proof.boundRepository ||
          input.verifiedServer.hosting !== "selfHosted" || input.verifiedServer.url !== proof.url ||
          proof.expiresAt <= Date.now()) return refused("The repository setup proof is no longer current.");
      await ctx.db.delete(proof._id);
      if ((organization.githubOwner && organization.githubOwner.id !== repository.ownerImmutableId) ||
          input.githubProof.permission !== "admin" || !/^[1-9][0-9]*$/.test(input.githubProof.authenticatedUserId) ||
          input.githubProof.authenticatedUserId !== input.githubProof.collaboratorUserId ||
          `refs/heads/${input.githubProof.defaultBranch}` !== DEFAULT_BRANCH_REF ||
          !/^[1-9][0-9]*$/.test(repository.immutableId) || !/^[1-9][0-9]*$/.test(repository.ownerImmutableId) ||
          repository.owner.toLowerCase() !== proof.owner.toLowerCase() || repository.name.toLowerCase() !== proof.repository.toLowerCase() ||
          repository.id !== `${repository.owner}/${repository.name}`) return refused("GitHub did not confirm admin access to the requested repository on its required branch.");
    } else if (organization.convexServer?.hosting === "selfHosted") {
      return refused("A self-hosted server needs independent proof of repository control.");
    }
    const recorded = await ctx.db.query("organizationRequiredResources").withIndex("by_organization_and_name", (q) => q.eq("organizationId", organization._id).eq("name", resource.name)).unique();
    if (recorded !== null) {
      const row = await ctx.db.get(recorded.codeRepositoryId);
      if (row !== null && row.repositoryId === repository.immutableId && row.repositoryOwnerId === repository.ownerImmutableId) return answer;
      return refused(`${organization.name}'s ${resource.label.toLowerCase()} is already chosen.`);
    }
    const server = organization.convexServer;
    if (server === undefined) return refused(`${organization.name} has no Convex server yet.`);
    if (!input.githubProof && (server.hosting !== "managed" || input.verifiedServer.hosting !== "managed" || server.url !== input.verifiedServer.url || server.team !== input.verifiedServer.team)) {
      return refused("The organization server changed while verifying its repository.");
    }
    const sameIds = await ctx.db.query("codeRepositories").withIndex("by_github_ids", (q) => q.eq("repositoryId", repository.immutableId)).collect();
    if (sameIds.some(({ organizationId }) => organizationId !== organization._id)) return refused(`${repository.owner}/${repository.name} belongs to another organization.`);
    // Every repository of a GitHub account bound to an organization joins it on its first run, row or not yet.
    const ownerBound = await ctx.db.query("organizations").withIndex("by_github_owner_id", (q) => q.eq("githubOwner.id", repository.ownerImmutableId)).unique();
    if (ownerBound !== null && ownerBound._id !== organization._id) return refused(`${repository.owner}/${repository.name} belongs to another organization.`);
    if (input.githubProof && sameIds.some(row => row.repositoryOwnerId !== repository.ownerImmutableId)) return refused("The repository owner changed.");
    const existing = sameIds.find(({ repositoryOwnerId }) => repositoryOwnerId === repository.ownerImmutableId);
    if (resource.deploysServer && server.codeRepositoryId !== undefined && server.codeRepositoryId !== existing?._id) {
      return refused(`${organization.name}'s Convex server is already deployed by another repository.`);
    }
    const codeRepositoryId = existing?._id ?? await ctx.db.insert("codeRepositories", {
      organizationId: organization._id, repositoryId: repository.immutableId, repositoryOwnerId: repository.ownerImmutableId, owner: repository.owner, name: repository.name,
    });
    await ctx.db.insert("organizationRequiredResources", {
      organizationId: organization._id, name: resource.name, provider: resource.provider, type: resource.type,
      codeRepositoryId,
    });
    if (resource.deploysServer) await ctx.db.patch(organization._id, { convexServer: { ...server, codeRepositoryId } });
    return answer;
  },
});

/** Public workflow packages, annotated only with the signed-in member's organization data. */
export const workflowCatalog = query({
  args: namedOrganization,
  returns: workflowCatalogAnswer,
  handler: async (ctx, named): Promise<Infer<typeof workflowCatalogAnswer>> => {
    const { organization, role } = await memberOf(ctx.db, { session: await resolveSession(ctx.db, named.sessionToken), name: named.name });
    const [packages, snapshot] = await Promise.all([
      ctx.db.query("publicPackageNames").withIndex("by_kind_and_name", q => q.eq("kind", "workflow")).collect(),
      ctx.db.query("organizationSnapshots").withIndex("by_organization", q => q.eq("organizationId", organization._id)).unique(),
    ]);
    const current = snapshot?.workflows;
    const bindings = current && sameSnapshotTarget(organization.convexServer, current.target) && current.value.status === "read"
      ? current.value.resourceBindings ?? [] : [];
    const declared = packages.flatMap(({ workflowMetadata }) =>
      workflowMetadata?.value.status === "ready" ? workflowMetadata.value.workflows : []);
    const counts = new Map<string, number>();
    for (const { name } of declared) counts.set(name, (counts.get(name) ?? 0) + 1);
    const connections = declared.some(({ resources }) => resources.length > 0) ? await readWorkflowResourceConnections(ctx, organization) : [];
    return {
      canManage: role === "owner",
      packages: packages.map(({ name, workflowMetadata }) => {
        const metadata = workflowMetadata?.value;
        return {
          name, npmUrl: "https://www.npmjs.com/package/" + encodeURIComponent(name),
          status: metadata?.status ?? "pending", version: metadata?.version ?? null,
          workflows: metadata?.status !== "ready" ? [] : metadata.workflows.map((workflow) => ({
            name: workflow.name,
            resources: workflow.resources.map((resource) => {
              const matching = connections.filter(({ types }) => types.some(({ provider, type }) => provider === resource.provider && type === resource.type));
              const bound = counts.get(workflow.name) === 1 ? bindings.find((binding) =>
                binding.workflow === workflow.name && binding.resource === resource.name &&
                binding.provider === resource.provider && binding.type === resource.type) : undefined;
              const connection = matching.find(({ connection }) => connection === bound?.connection);
              const instance = connection?.resources.find(({ type, id }) => type === resource.type && id === bound?.instance);
              return {
                ...resource, connectorPresent: matching.length > 0,
                binding: connection && bound ? { connectionId: connection.connection, resourceId: bound.instance, resourceName: instance?.name ?? bound.instance } : null,
              };
            }),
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
    const { organization, role } = await memberOf(ctx.db, { session: await resolveSession(ctx.db, named.sessionToken), name: named.name });
    return { role, ...(organization.convexServer === undefined ? {} : { convexServer: organization.convexServer }) };
  },
});

/** The address Jive's team token may be sent to: a managed server recorded in Jive's own team. */
function readableServer(server: ConvexServer | undefined): Option.Option<{ readonly url: string; readonly token: string }> {
  return Option.flatMap(usageReader(), ({ team, token }) =>
    server?.hosting === "managed" && server.team === team ? Option.some({ url: server.url, token }) : Option.none());
}

/**
 * The workflows installed on the organization's server (`model/organizationWorkflows.ts`), for its members. Membership
 * is decided before the server is asked and again after, and a server recorded meanwhile is answered without the old one's.
 * `unreadable` for a self-hosted server, which Jive doesn't ask.
 */
export const workflows = action({
  args: namedOrganization,
  returns: organizationWorkflows,
  handler: async (ctx, named): Promise<Infer<typeof organizationWorkflows>> => {
    const before: Infer<typeof memberServerAnswer> = await ctx.runQuery(internal.organizations.memberServer, named);
    if (before.convexServer === undefined) return { status: "read", workflows: [] };
    const maybeServer = readableServer(before.convexServer);
    if (Option.isNone(maybeServer)) return { status: "unreadable" };
    const read = await readWorkflows(maybeServer.value);
    const after: Infer<typeof memberServerAnswer> = await ctx.runQuery(internal.organizations.memberServer, named);
    return before.convexServer.hosting === "managed" && sameSnapshotTarget(after.convexServer, before.convexServer)
      ? read : { status: "unreadable" };
  },
});

const billingAnswer = v.union(
  v.object({ hosting: v.literal("none") }),
  v.object({ hosting: v.literal("selfHosted") }),
  v.object({ hosting: v.literal("managed"), usage: v.union(measuredBilling, v.object({ status: v.literal("unavailable") }), v.object({ status: v.literal("ownersOnly") })) }),
);

/**
 * How the organization's server is hosted, for its members, and for an owner, what a managed one used this month and its
 * projected cost (`model/organizationBilling.ts`), read as `usage` reads it. The role is decided before the read and again after.
 */
export const billing = action({
  args: namedOrganization,
  returns: billingAnswer,
  handler: async (ctx, named): Promise<Infer<typeof billingAnswer>> => {
    const before: Infer<typeof memberServerAnswer> = await ctx.runQuery(internal.organizations.memberServer, named);
    if (before.convexServer?.hosting !== "managed") return { hosting: before.convexServer?.hosting ?? "none" };
    if (before.role !== "owner") return { hosting: "managed", usage: { status: "ownersOnly" } };
    const maybeServer = readableServer(before.convexServer);
    if (Option.isNone(maybeServer)) return { hosting: "managed", usage: { status: "unavailable" } };
    const { url, token } = maybeServer.value;
    const read = await readCurrentMonthUsage({ deploymentUrl: url, token }).then(Option.some, () => Option.none());
    const after: Infer<typeof memberServerAnswer> = await ctx.runQuery(internal.organizations.memberServer, named);
    if (after.role !== "owner") return { hosting: "managed", usage: { status: "ownersOnly" } };
    if (Option.isNone(read) || after.convexServer?.url !== url) return { hosting: "managed", usage: { status: "unavailable" } };
    return { hosting: "managed", usage: billingOf({ usage: read.value, now: Date.now() }) };
  },
});

/** Live membership and the current server binding determine what a subscription can see. */
export const workflowsSnapshot = query({
  args: namedOrganization,
  returns: v.union(v.null(), organizationWorkflows),
  handler: async (ctx, named) => {
    const { organization } = await memberOf(ctx.db, { session: await resolveSession(ctx.db, named.sessionToken), name: named.name });
    if (!organization.convexServer) return { status: "read" as const, workflows: [] };
    if (Option.isNone(readableServer(organization.convexServer))) return { status: "unreadable" as const };
    const row = await ctx.db.query("organizationSnapshots").withIndex("by_organization", q => q.eq("organizationId", organization._id)).unique();
    return row?.workflows && sameSnapshotTarget(organization.convexServer, row.workflows.target) ? row.workflows.value : null;
  },
});

/** Owners subscribe to current-period usage for their current deployment. Members can see hosting only. */
export const billingSnapshot = query({
  args: namedOrganization,
  returns: v.union(v.null(), billingAnswer),
  handler: async (ctx, named): Promise<Infer<typeof billingAnswer> | null> => {
    const { organization, role } = await memberOf(ctx.db, { session: await resolveSession(ctx.db, named.sessionToken), name: named.name });
    const server = organization.convexServer;
    if (server?.hosting !== "managed") return { hosting: server?.hosting ?? "none" };
    if (role !== "owner") return { hosting: "managed" as const, usage: { status: "ownersOnly" as const } };
    if (Option.isNone(readableServer(server))) return { hosting: "managed" as const, usage: { status: "unavailable" as const } };
    const row = await ctx.db.query("organizationSnapshots").withIndex("by_organization", q => q.eq("organizationId", organization._id)).unique();
    if (!row?.billing || !sameSnapshotTarget(server, row.billing.target)) return null;
    const usage = row.billing.month === utcMonth(Date.now()) ? row.billing.value : { status: "unavailable" as const };
    return { hosting: "managed" as const, usage };
  },
});

/** Migrates existing owners once; deleting a membership after this is permanent across deployments. */
export const initializeMemberships = internalMutation({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    for (const organization of await ctx.db.query("organizations").collect()) await initializeOwnerMembership(ctx.db, organization);
    return null;
  },
});
