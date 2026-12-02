"use node";

import { v } from "convex/values";
import { internalAction } from "./_generated/server";
import { readNpmWorkflowMetadata } from "./model/npmWorkflowArchive";
import { publishWorkflowMetadata, refreshWorkflowCatalog, workflowCatalogPage } from "./model/workflowCatalogReferences";

/** Refresh a bounded batch and enqueue the next one. Public catalog queries do no registry I/O. */
export const refresh = internalAction({
  args: { after: v.optional(v.string()) },
  returns: v.null(),
  handler: async (ctx, { after = "" }) => {
    const page = await ctx.runQuery(workflowCatalogPage, { after });
    for (const { name, metadata } of page) {
      const sampledAt = Date.now();
      const refreshed = await readNpmWorkflowMetadata(name, metadata);
      if (refreshed === metadata) continue;
      await ctx.runMutation(publishWorkflowMetadata, { name, sampledAt, metadata: refreshed });
    }
    const last = page.at(-1);
    if (last) await ctx.scheduler.runAfter(0, refreshWorkflowCatalog, { after: last.name });
    return null;
  },
});
