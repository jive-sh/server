import { ConvexError, v } from "convex/values";
import { internal } from "./_generated/api";
import { internalAction, internalMutation } from "./_generated/server";
import { organizationsOwnedBy } from "./model/organizationOwner";
import { managedCreationOf } from "./model/billing";
import { NOT_SIGNED_IN } from "./model/sessions";
import { jiveTeam, jiveTeamApi, JIVE_SERVER_PROJECT, publicConvexServer, publicConvexServerOf } from "./model/convexServers";
import { createProject, createProductionDeployment, teamOfToken } from "./model/convexManagementApi";
import { accountOfSession, findProductionDeployment, findProject, managedRefusalFor } from "./model/beforeOption";

const projectRecord = v.object({ id: v.number(), slug: v.string(), team: v.number() });
const PRODUCTION_REFERENCE = "production";

/** Reserve the name for this account before any action can claim an external write. */
export const reserve = internalMutation({
  args: { sessionToken: v.string(), name: v.string() },
  returns: v.union(
    v.object({ status: v.literal("ready"), server: publicConvexServer }),
    v.object({ status: v.literal("pending"), id: v.id("organizationCreations"), accountId: v.id("accounts"), project: v.optional(projectRecord), projectRequested: v.boolean() }),
  ),
  handler: async (ctx, { sessionToken, name }) => {
    const account = await accountOfSession(ctx.db, sessionToken);
    if (account === null) throw new ConvexError(NOT_SIGNED_IN);
    const refusal = await managedRefusalFor(ctx.db, { account, name });
    if (refusal !== null) throw new ConvexError(refusal);
    const reservation = await ctx.db.query("organizationCreations").withIndex("by_name", q => q.eq("name", name)).unique();
    const organization = await ctx.db.query("organizations").withIndex("by_name", q => q.eq("name", name)).unique();
    if (reservation !== null && reservation.accountId !== account._id) throw new ConvexError("This account may not create this organization.");
    if (organization !== null) {
      const owned = await organizationsOwnedBy(ctx.db, account._id);
      if (reservation !== null && organization.createdByAccountId === account._id && owned.some(row => row._id === organization._id) && organization.convexServer?.hosting === "managed") {
        const { convexServer } = organization;
        if (!reservation.bootstrapQueued && organization.templateBootstrap === undefined && convexServer.codeRepositoryId === undefined &&
          reservation.project?.slug === name && reservation.project.team === convexServer.team) {
          await ctx.db.patch(organization._id, { templateBootstrap: { status: "queued", url: convexServer.url } });
          await ctx.db.patch(reservation._id, { bootstrapQueued: true });
          await ctx.scheduler.runAfter(0, internal.organizationBootstraps.run, { organizationId: organization._id });
        }
        return { status: "ready" as const, server: publicConvexServerOf(organization.convexServer) };
      }
      throw new ConvexError(`An organization named ${name} already exists.`);
    }
    const id = reservation?._id ?? await ctx.db.insert("organizationCreations", { name, accountId: account._id, projectRequested: false, deploymentRequested: false });
    return {
      status: "pending" as const,
      id,
      accountId: account._id,
      project: reservation?.project,
      projectRequested: reservation?.projectRequested ?? false,
    };
  },
});

/** An external POST is allowed once per step. Keep the claim if its response is lost. */
export const claim = internalMutation({
  args: { id: v.id("organizationCreations"), sessionToken: v.string(), step: v.union(v.literal("project"), v.literal("deployment")) },
  returns: v.boolean(),
  handler: async (ctx, { id, sessionToken, step }) => {
    const reservation = await ctx.db.get(id);
    const account = await accountOfSession(ctx.db, sessionToken);
    // The project claim is where Jive starts paying, so the gate decides there; the deployment finishes what it started.
    const mayGoOn = step === "deployment" && reservation?.projectRequested === true ? true : account !== null && (await managedCreationOf(ctx.db, account)).status === "allowed";
    if (account === null || reservation === null || reservation.accountId !== account._id || !mayGoOn) {
      throw new ConvexError(NOT_SIGNED_IN);
    }
    if (await ctx.db.query("organizations").withIndex("by_name", q => q.eq("name", reservation.name)).unique() !== null) return false;
    if (step === "project") {
      if (reservation.projectRequested) return false;
      await ctx.db.patch(id, { projectRequested: true });
    } else {
      if (reservation.project === undefined || reservation.deploymentRequested) return false;
      await ctx.db.patch(id, { deploymentRequested: true });
    }
    return true;
  },
});

/** Record the response before another allocation. No credential is stored, and a revoked session cannot erase evidence. */
export const recordProject = internalMutation({
  args: { id: v.id("organizationCreations"), project: projectRecord },
  returns: v.null(),
  handler: async (ctx, { id, project }) => {
    const reservation = await ctx.db.get(id);
    if (reservation === null || !reservation.projectRequested || reservation.name !== project.slug) throw new Error("The project does not belong to this reservation.");
    if (reservation.project !== undefined && (reservation.project.id !== project.id || reservation.project.team !== project.team)) throw new Error("The reservation already records another project.");
    await ctx.db.patch(id, { project });
    return null;
  },
});

/** Allocation and recovery share the same fence; an unknown outcome never results in a second create request. */
export const managed = internalAction({
  args: { sessionToken: v.string(), name: v.string() },
  returns: publicConvexServer,
  handler: async (ctx, { sessionToken, name }) => {
    const reserved = await ctx.runMutation(internal.organizationCreations.reserve, { sessionToken, name });
    if (reserved.status === "ready") return reserved.server;
    const api = jiveTeamApi();
    const team = jiveTeam();
    if (await teamOfToken(api) !== team || name === JIVE_SERVER_PROJECT) throw new ConvexError("This is not an organization deployment target.");
    let project;
    if (reserved.project === undefined) {
      if (reserved.projectRequested) throw new ConvexError("Organization project allocation is in progress or its response is unknown.");
      if (await findProject(api, { team, slug: name }) !== undefined) throw new ConvexError(`Jive's Convex team already has a project "${name}"; choose another name.`);
      if (!await ctx.runMutation(internal.organizationCreations.claim, { id: reserved.id, sessionToken, step: "project" })) {
        throw new ConvexError("Organization project allocation is already in progress.");
      }
      project = await createProject(api, { team, slug: name });
      await ctx.runMutation(internal.organizationCreations.recordProject, { id: reserved.id, project: { ...project, team } });
    } else {
      project = await findProject(api, { team, slug: name });
      if (reserved.project.team !== team || project === undefined || project.id !== reserved.project.id) throw new ConvexError("The reserved project could not be verified.");
    }
    let deployment = await findProductionDeployment(api, { project, reference: PRODUCTION_REFERENCE });
    if (deployment === undefined) {
      if (!await ctx.runMutation(internal.organizationCreations.claim, { id: reserved.id, sessionToken, step: "deployment" })) {
        throw new ConvexError("The reserved project's deployment is in progress or its response is unknown.");
      }
      deployment = await createProductionDeployment(api, { project, region: "aws-us-east-1", reference: PRODUCTION_REFERENCE });
    }
    // Finalization authenticates again and uses the existing insert path, including its owner membership.
    const final = await ctx.runMutation(internal.organizationCreations.reserve, { sessionToken, name });
    if (final.status === "ready") return final.server;
    const server = { hosting: "managed" as const, url: deployment.deploymentUrl, team };
    await ctx.runMutation(internal.organizations.insert, { name, convexServer: server, createdByAccountId: reserved.accountId, sessionToken, bootstrapTemplate: true });
    return publicConvexServerOf(server);
  },
});
