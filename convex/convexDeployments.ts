import { v } from "convex/values";
import { internalMutation } from "./_generated/server";

/**
 * The records behind kind `convex-deployment` (`model/convexDeploymentCloud.ts`): one row per organization and
 * name, bound to the code repository that first provisioned it, with a claim so that one provisioning acts at a
 * time. Convex's Management API is called from the action; these only read and write the row.
 */

/** How long a claim lasts, so a claim left by an action that died is taken over. */
const CLAIM_MS = 5 * 60 * 1000;

/** What the action learns before it calls Convex: go ahead with what is recorded, wait, or stop. */
export const claimAnswer = v.union(
  v.object({
    status: v.literal("claimed"),
    recordId: v.id("convexDeployments"),
    projectId: v.union(v.null(), v.number()),
    projectCreationStarted: v.boolean(),
  }),
  v.object({ status: v.literal("inProgress"), retryAfterSeconds: v.number() }),
  v.object({ status: v.literal("refused"), reason: v.string() }),
);

export const claim = internalMutation({
  args: { organizationId: v.id("organizations"), codeRepositoryId: v.id("codeRepositories"), name: v.string() },
  returns: claimAnswer,
  handler: async (ctx, { organizationId, codeRepositoryId, name }) => {
    const now = Date.now();
    const existing = await ctx.db
      .query("convexDeployments")
      .withIndex("by_organization_and_name", (q) => q.eq("organizationId", organizationId).eq("name", name))
      .unique();
    if (existing === null) {
      const recordId = await ctx.db.insert("convexDeployments", {
        organizationId, codeRepositoryId, name, projectId: null, projectCreationStarted: false, deploymentName: null, claimedUntil: now + CLAIM_MS,
      });
      return { status: "claimed" as const, recordId, projectId: null, projectCreationStarted: false };
    }
    if (existing.codeRepositoryId !== codeRepositoryId) {
      const owner = await ctx.db.get(existing.codeRepositoryId);
      const ownerName = owner !== null ? `${owner.owner}/${owner.name}` : existing.codeRepositoryId;
      return { status: "refused" as const, reason: `the Convex deployment "${name}" belongs to ${ownerName}, which provisioned it first` };
    }
    if (existing.claimedUntil > now) return { status: "inProgress" as const, retryAfterSeconds: 10 };
    await ctx.db.patch(existing._id, { claimedUntil: now + CLAIM_MS });
    return { status: "claimed" as const, recordId: existing._id, projectId: existing.projectId, projectCreationStarted: existing.projectCreationStarted };
  },
});

/** Marks that this provisioning is about to create the project, so a retry after a crash adopts the project it made. */
export const startProjectCreation = internalMutation({
  args: { recordId: v.id("convexDeployments") },
  returns: v.null(),
  handler: async (ctx, { recordId }) => {
    await ctx.db.patch(recordId, { projectCreationStarted: true });
    return null;
  },
});

export const recordProject = internalMutation({
  args: { recordId: v.id("convexDeployments"), projectId: v.number() },
  returns: v.null(),
  handler: async (ctx, { recordId, projectId }) => {
    await ctx.db.patch(recordId, { projectId });
    return null;
  },
});

/** Records the deployment, when known, and releases the claim, however the provisioning ended. */
export const release = internalMutation({
  args: { recordId: v.id("convexDeployments"), deploymentName: v.union(v.null(), v.string()) },
  returns: v.null(),
  handler: async (ctx, { recordId, deploymentName }) => {
    await ctx.db.patch(recordId, { claimedUntil: 0, ...(deploymentName === null ? {} : { deploymentName }) });
    return null;
  },
});
