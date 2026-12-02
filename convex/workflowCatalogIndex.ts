import { v } from "convex/values";
import { internalMutation, internalQuery } from "./_generated/server";
import { publishedWorkflowMetadata } from "./model/workflowCatalog";

export const page = internalQuery({
  args: { after: v.string() },
  returns: v.array(v.object({ name: v.string(), metadata: v.optional(publishedWorkflowMetadata) })),
  handler: async ({ db }, { after }) => {
    const rows = await db.query("publicPackageNames").withIndex("by_kind_and_name", (q) => q.eq("kind", "workflow").gt("name", after)).take(5);
    return rows.map(({ name, workflowMetadata }) => ({ name, ...(workflowMetadata ? { metadata: workflowMetadata.value } : {}) }));
  },
});

export const publish = internalMutation({
  args: { name: v.string(), sampledAt: v.number(), metadata: publishedWorkflowMetadata },
  returns: v.null(),
  handler: async ({ db }, { name, sampledAt, metadata }) => {
    const row = await db.query("publicPackageNames").withIndex("by_name", (q) => q.eq("name", name)).unique();
    if (row?.kind === "workflow" && (row.workflowMetadata?.sampledAt ?? 0) < sampledAt) {
      await db.patch(row._id, { workflowMetadata: { sampledAt, value: metadata } });
    }
    return null;
  },
});
