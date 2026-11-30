import { ConvexError, v } from "convex/values";
import { components, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { action, internalMutation, internalQuery, query, type DatabaseReader } from "./_generated/server";
import { CONVEX_DEPLOYMENT_IMPLEMENTATION, convexServer, convexServerChoice, createManagedConvexServer, ORGANIZATION_NAME, publicConvexServer, publicConvexServerOf, type ConvexServer } from "./model/convexServers";
import { currentMonthUsage, readCurrentMonthUsage } from "./model/convexDeploymentUsage";
import { deployTargetOf } from "./model/deployTarget";
import { accountOfSession, mayCreateOrganizations, maySeedAdopt, NOT_THE_OWNER, organizationsOwnedBy, REGISTERED_OWNER_USERNAME } from "./model/organizationOwner";
import { REGISTRATIONS } from "./model/registrations";
import { NOT_SIGNED_IN, resolveSession } from "./model/sessions";

/**
 * The organizations on Jive. Jive records no organization membership yet (README, "Not built yet"), so no
 * organization names its members or anyone's role, and every signed-in account sees the same list: each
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
    if (await resolveSession(ctx.db, sessionToken) === null) throw new ConvexError(NOT_SIGNED_IN);
    const organizations = await ctx.db.query("organizations").withIndex("by_name").collect();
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
 * Creates an organization with its Convex server, owned by the signed-in person, who must be the one account that may
 * create one (`model/organizationOwner.ts`). They choose the server: `managed`, where Jive creates the
 * server in its own Convex team, or `selfHosted`, the address and admin key of a Convex backend they run. Refuses a
 * name already taken, checked before a managed server is created and again when the
 * organization is recorded. The new organization is bound to no GitHub account, so no repository joins it yet.
 */
export const create = action({
  args: { sessionToken: v.string(), name: v.string(), convexServer: convexServerChoice },
  returns: v.object({ name: v.string(), convexServer: publicConvexServer }),
  handler: async (ctx, { sessionToken, name, convexServer: choice }) => {
    // Managed and self-hosted alike, and before anything is created: a self-hosted row names its creator's server and key.
    const caller = await ctx.runQuery(internal.organizations.creator, { sessionToken });
    if (caller.status === "notSignedIn") throw new ConvexError(NOT_SIGNED_IN);
    if (caller.status === "mayNotCreate") throw new ConvexError("This account may not create an organization.");
    if (!ORGANIZATION_NAME.test(name)) throw new ConvexError("An organization name is 3 to 64 lowercase letters, digits and inner hyphens.");
    if (choice.hosting === "selfHosted" && !/^https?:\/\/[^/\s]+/.test(choice.url)) {
      throw new ConvexError("A self-hosted Convex server's address is an http or https URL.");
    }
    if (await ctx.runQuery(internal.organizations.isNameTaken, { name })) throw new ConvexError(`An organization named ${name} already exists.`);
    const created: ConvexServer = choice.hosting === "managed"
      ? await createManagedConvexServer({ organizationName: name })
      : { hosting: "selfHosted", url: choice.url };
    const organizationId = await ctx.runMutation(internal.organizations.insert, { name, convexServer: created, createdByAccountId: caller.accountId });
    if (choice.hosting === "selfHosted") await ctx.runAction(components.accountKeys.convexServer.save, { organizationId, credential: choice.adminKey });
    return { name, convexServer: publicConvexServerOf(created) };
  },
});

const deployTargetAnswer = v.union(
  v.object({ status: v.literal("allowed"), convexServer }),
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
  const bound = organization?.convexServer?.codeRepositoryId;
  return deployTargetOf({
    organization,
    repository: await db.get(target.codeRepositoryId),
    boundRepository: bound === undefined ? null : await db.get(bound),
    askedByAccountId: target.askedByAccountId,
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
    return { status: "allowed" as const, convexServer: server };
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

/** Whether the session's account may create an organization, and which account it is. */
export const creator = internalQuery({
  args: { sessionToken: v.string() },
  returns: v.union(
    v.object({ status: v.literal("mayCreate"), accountId: v.id("accounts") }),
    v.object({ status: v.literal("mayNotCreate") }),
    v.object({ status: v.literal("notSignedIn") }),
  ),
  handler: async (ctx, { sessionToken }) => {
    const account = await accountOfSession(ctx.db, sessionToken);
    if (account === null) return { status: "notSignedIn" as const };
    return mayCreateOrganizations(account) ? { status: "mayCreate" as const, accountId: account._id } : { status: "mayNotCreate" as const };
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
 * Records `REGISTERED_OWNER_USERNAME` as the owner of a registered organization that has none: registrations make rows
 * no account created. Only a name in `REGISTRATIONS`, on a row a registration may take over, and never over a recorded
 * owner. Answers whether it recorded one; a deployment without that account records none.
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
    const account = await ctx.db.query("accounts").withIndex("by_username", (q) => q.eq("username", REGISTERED_OWNER_USERNAME)).unique();
    if (account === null) return false;
    await ctx.db.patch(organization._id, { ownerAccountId: account._id });
    return true;
  },
});

export const isNameTaken = internalQuery({
  args: { name: v.string() },
  returns: v.boolean(),
  handler: async (ctx, { name }) => await ctx.db.query("organizations").withIndex("by_name", (q) => q.eq("name", name)).unique() !== null,
});

/** Records a new organization with its Convex server, owned by its creator, and configures its `convex-deployment` implementation. */
export const insert = internalMutation({
  args: { name: v.string(), convexServer, createdByAccountId: v.id("accounts") },
  returns: v.id("organizations"),
  handler: async (ctx, { name, convexServer, createdByAccountId }) => {
    if (await ctx.db.query("organizations").withIndex("by_name", (q) => q.eq("name", name)).unique() !== null) {
      throw new ConvexError(`An organization named ${name} already exists.`);
    }
    const organizationId = await ctx.db.insert("organizations", { name, convexServer, createdByAccountId, ownerAccountId: createdByAccountId });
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
 * An organization's Convex server address, or null when it has none: what an organization package's `deploy-plan`
 * names as its deploy's URL. It runs in the build job, which cannot sign in, so this needs no session; `list` shows the
 * same address to any signed-in account.
 */
export const convexServerUrl = query({
  args: { name: v.string() },
  returns: v.union(v.null(), v.string()),
  handler: async (ctx, { name }) => {
    const organization = await ctx.db.query("organizations").withIndex("by_name", (q) => q.eq("name", name)).unique();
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
    return await Promise.all(caller.managed.map(async ({ name, url }) => {
      try {
        return { name, usage: { status: "measured" as const, ...await readCurrentMonthUsage({ deploymentUrl: url, token: token.trim() }) } };
      } catch {
        return { name, usage: { status: "unavailable" as const, reason: "Its Convex deployment did not report its usage." } };
      }
    }));
  },
});
