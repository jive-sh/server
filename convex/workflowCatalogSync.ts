"use node";

import { v } from "convex/values";
import { Array as Arr, Option } from "effect";
import { internalAction } from "./_generated/server";
import { readNpmWorkflowMetadata } from "./model/npmWorkflowArchive";
import { publishWorkflowMetadata, refreshWorkflowCatalog, workflowCatalogPage } from "./model/workflowCatalogReferences";

/** Refresh a bounded batch and enqueue the next one. Public catalog queries do no registry I/O. */
export const refresh = internalAction({
  args: { after: v.optional(v.string()) },
  returns: v.null(),
  handler: async (ctx, args) => {
    // The first batch starts before every name.
    const after = Option.getOrElse(Option.fromUndefinedOr(args.after), () => "");
    const page = await ctx.runQuery(workflowCatalogPage, { after });
    for (const entry of page) {
      const sampledAt = Date.now();
      const maybeKnown = Option.fromUndefinedOr(entry.metadata);
      const metadata = await readNpmWorkflowMetadata(entry.name, maybeKnown);
      // The very object that was known: an answer equal to it but read again is published, with its new time.
      if (Option.exists(maybeKnown, (known) => known === metadata)) continue;
      await ctx.runMutation(publishWorkflowMetadata, { name: entry.name, sampledAt, metadata });
    }
    const maybeLast = Arr.last(page);
    if (Option.isSome(maybeLast)) await ctx.scheduler.runAfter(0, refreshWorkflowCatalog, { after: maybeLast.value.name });
  },
});
