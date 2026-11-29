import { ConvexError, v } from "convex/values";
import { components, internal } from "./_generated/api";
import { action, internalMutation, internalQuery, query } from "./_generated/server";
import { CONVEX_DEPLOYMENT_IMPLEMENTATION, convexServer, convexServerChoice, convexServerFor, ORGANIZATION_NAME, publicConvexServer, publicConvexServerOf } from "./model/convexServers";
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
 * Creates an organization with its Convex server, chosen by the signed-in person: `managed`, where Jive creates the
 * server in its own Convex team, or `selfHosted`, the address and admin key of a Convex backend they run. Refuses a
 * name already taken, checked before a managed server is created and again when the
 * organization is recorded. The new organization is bound to no GitHub account, so no repository joins it yet.
 */
export const create = action({
  args: { sessionToken: v.string(), name: v.string(), convexServer: convexServerChoice },
  returns: v.object({ name: v.string(), convexServer: publicConvexServer }),
  handler: async (ctx, { sessionToken, name, convexServer: choice }) => {
    if (!await ctx.runQuery(internal.organizations.isSignedIn, { sessionToken })) throw new ConvexError(NOT_SIGNED_IN);
    if (!ORGANIZATION_NAME.test(name)) throw new ConvexError("An organization name is 3 to 64 lowercase letters, digits and inner hyphens.");
    if (choice.hosting === "selfHosted" && !/^https?:\/\/[^/\s]+/.test(choice.url)) {
      throw new ConvexError("A self-hosted Convex server's address is an http or https URL.");
    }
    if (await ctx.runQuery(internal.organizations.isNameTaken, { name })) throw new ConvexError(`An organization named ${name} already exists.`);
    const created = await convexServerFor({ organizationName: name, choice });
    const organizationId = await ctx.runMutation(internal.organizations.insert, { name, convexServer: created.server });
    await ctx.runAction(components.accountKeys.convexServer.save, { organizationId, credential: created.credential });
    return { name, convexServer: publicConvexServerOf(created.server) };
  },
});

export const isSignedIn = internalQuery({
  args: { sessionToken: v.string() },
  returns: v.boolean(),
  handler: async (ctx, { sessionToken }) => await resolveSession(ctx.db, sessionToken) !== null,
});

export const isNameTaken = internalQuery({
  args: { name: v.string() },
  returns: v.boolean(),
  handler: async (ctx, { name }) => await ctx.db.query("organizations").withIndex("by_name", (q) => q.eq("name", name)).unique() !== null,
});

/** Records a new organization with its Convex server, and configures its `convex-deployment` implementation. */
export const insert = internalMutation({
  args: { name: v.string(), convexServer },
  returns: v.id("organizations"),
  handler: async (ctx, { name, convexServer }) => {
    if (await ctx.db.query("organizations").withIndex("by_name", (q) => q.eq("name", name)).unique() !== null) {
      throw new ConvexError(`An organization named ${name} already exists.`);
    }
    const organizationId = await ctx.db.insert("organizations", { name, convexServer });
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
