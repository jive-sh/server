import { ConvexError, v } from "convex/values";
import { internal } from "./_generated/api";
import { internalAction, internalMutation, query } from "./_generated/server";
import { collectNpmWorkflows } from "./model/npmWorkflows";
import { NOT_SIGNED_IN, resolveSession } from "./model/sessions";
import { workflow } from "./model/workflowValues";

// An action can run for at most ten minutes. Its successor can reclaim an abandoned attempt.
const LEASE_MS = 15 * 60 * 1000;

export const list = query({
  args: { sessionToken: v.string() },
  returns: v.object({ collectedAt: v.union(v.number(), v.null()), workflows: v.array(workflow) }),
  handler: async (ctx, { sessionToken }) => {
    const session = await resolveSession(ctx.db, sessionToken);
    if (session === null || await ctx.db.get(session.accountId) === null) throw new ConvexError(NOT_SIGNED_IN);
    const catalog = await ctx.db.query("workflowCatalog").unique();
    const active = catalog?.active;
    if (active === undefined) return { collectedAt: null, workflows: [] };
    const pages = await ctx.db.query("workflowCatalogPages")
      .withIndex("by_generation", (q) => q.eq("generation", active.generation)).collect();
    return {
      collectedAt: active.collectedAt,
      workflows: pages.flatMap((page) => page.workflows).sort((left, right) => left.name.localeCompare(right.name, "en")),
    };
  },
});

export const begin = internalMutation({
  args: { generation: v.string() },
  returns: v.union(v.null(), v.array(v.string())),
  handler: async (ctx, { generation }) => {
    const catalog = await ctx.db.query("workflowCatalog").unique();
    const startedAt = Date.now();
    if (catalog?.attempt !== undefined && startedAt - catalog.attempt.startedAt < LEASE_MS) return null;
    if (catalog?.attempt !== undefined) await ctx.scheduler.runAfter(0, internal.workflows.discard, { generation: catalog.attempt.generation });
    const attempt = { generation, startedAt };
    if (catalog === null) await ctx.db.insert("workflowCatalog", { attempt });
    else await ctx.db.patch(catalog._id, {
      attempt,
      ...(catalog.attempt === undefined ? {} : { lastError: { at: startedAt, reason: "Previous workflow collection did not finish" } }),
    });
    return (await ctx.db.query("organizations").collect()).map(({ name }) => name);
  },
});

export const stage = internalMutation({
  args: { generation: v.string(), workflows: v.array(workflow) },
  returns: v.null(),
  handler: async (ctx, { generation, workflows }) => {
    const catalog = await ctx.db.query("workflowCatalog").unique();
    if (catalog?.attempt?.generation !== generation) throw new Error("Workflow collection lease ended");
    await ctx.db.insert("workflowCatalogPages", { generation, workflows });
    return null;
  },
});

const activated = v.object({ collectedAt: v.number(), soleWorkflow: v.union(v.string(), v.null()) });

export const finish = internalMutation({
  args: { generation: v.string(), error: v.optional(v.string()) },
  returns: v.union(activated, v.null()),
  handler: async (ctx, { generation, error }) => {
    const catalog = await ctx.db.query("workflowCatalog").unique();
    if (catalog?.attempt?.generation !== generation) return null;
    if (error !== undefined) {
      await ctx.db.patch(catalog._id, { attempt: undefined, lastError: { at: Date.now(), reason: error } });
      await ctx.scheduler.runAfter(0, internal.workflows.discard, { generation });
      return null;
    }
    const collectedAt = Date.now();
    await ctx.db.patch(catalog._id, { active: { generation, collectedAt }, attempt: undefined, lastError: undefined });
    if (catalog.active !== undefined) await ctx.scheduler.runAfter(0, internal.workflows.discard, { generation: catalog.active.generation });
    // Observe the newly activated rows so the deployment can verify its first live collection.
    const pages = await ctx.db.query("workflowCatalogPages").withIndex("by_generation", (q) => q.eq("generation", generation)).take(2);
    if (pages.length === 0) console.info("The Community Workflows snapshot is empty.");
    const firstPage = pages.length === 1 ? pages[0] : undefined;
    const soleWorkflow = firstPage?.workflows.length === 1 ? firstPage.workflows[0]!.name : null;
    return { collectedAt, soleWorkflow };
  },
});

export const discard = internalMutation({
  args: { generation: v.string() },
  returns: v.null(),
  handler: async (ctx, { generation }) => {
    const catalog = await ctx.db.query("workflowCatalog").unique();
    if (catalog?.active?.generation === generation || catalog?.attempt?.generation === generation) return null;
    const pages = await ctx.db.query("workflowCatalogPages").withIndex("by_generation", (q) => q.eq("generation", generation)).take(64);
    for (const page of pages) await ctx.db.delete(page._id);
    if (pages.length === 64) await ctx.scheduler.runAfter(0, internal.workflows.discard, { generation });
    return null;
  },
});

const collectionResult = v.union(
  v.object({ status: v.literal("collected"), collectedAt: v.number(), soleWorkflow: v.union(v.string(), v.null()) }),
  v.object({ status: v.literal("failed"), reason: v.string() }),
  v.object({ status: v.literal("busy") }),
);

export const refresh = internalAction({
  args: {},
  returns: collectionResult,
  handler: async (ctx): Promise<
    | { status: "collected"; collectedAt: number; soleWorkflow: string | null }
    | { status: "failed"; reason: string }
    | { status: "busy" }
  > => {
    const generation = crypto.randomUUID();
    const organizations = await ctx.runMutation(internal.workflows.begin, { generation });
    if (organizations === null) return { status: "busy" };
    try {
      await collectNpmWorkflows(organizations, (workflows) =>
        ctx.runMutation(internal.workflows.stage, { generation, workflows }));
      const collected = await ctx.runMutation(internal.workflows.finish, { generation });
      return collected === null ? { status: "busy" } : { status: "collected", ...collected };
    } catch (cause) {
      const reason = (cause instanceof Error ? cause.message : "Unknown npm collection failure").slice(0, 500);
      await ctx.runMutation(internal.workflows.finish, { generation, error: reason });
      return { status: "failed", reason };
    }
  },
});

/** Populate the catalog on deployment and return an observation of the committed collection to CI. */
export const refreshOnDeploy = internalAction({
  args: { sourceCommitSha: v.string(), environment: v.string() },
  returns: collectionResult,
  handler: (ctx) => ctx.runAction(internal.workflows.refresh, {}),
});
