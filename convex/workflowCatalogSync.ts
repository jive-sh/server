"use node";

import { v } from "convex/values";
import { Array as Arr, Equal, Option } from "effect";
import { internalAction } from "./_generated/server";
import { internal } from "./_generated/api";
import { isConvexPackageIndexerDisabled } from "./model/deploymentVariables";
import { readNpmCompletion, readNpmWorkflowMetadata } from "./model/npmWorkflowArchive";
import { publishWorkflowMetadata, refreshWorkflowCatalog, workflowCatalogPage } from "./model/workflowCatalogReferences";

/** Refresh a bounded batch and enqueue the next one. Public catalog queries do no registry I/O. */
export const refresh = internalAction({
  args: { after: v.optional(v.string()) },
  returns: v.null(),
  handler: async (ctx, args) => {
    if (isConvexPackageIndexerDisabled()) return;
    // The first batch starts before every name.
    const after = Option.getOrElse(Option.fromUndefinedOr(args.after), () => "");
    const page = await ctx.runQuery(workflowCatalogPage, { after });
    for (const entry of page) {
      const sampledAt = Date.now();
      const maybeKnown = Option.fromUndefinedOr(entry.metadata);
      const maybeWithInputs = Option.filter(
        maybeKnown,
        (known) => known.status === "ready" && known.workflows.every((workflow) => Option.isSome(Option.fromUndefinedOr(workflow.inputs))),
      );
      const metadata = await readNpmWorkflowMetadata(entry.name, maybeWithInputs);
      // An answer equal to the stored one, such as a deprecated package's every pass, isn't written again: each write
      // would end every cached read of the package index.
      if (Option.exists(maybeKnown, (known) => Equal.equals(known, metadata))) continue;
      await ctx.runMutation(publishWorkflowMetadata, { name: entry.name, sampledAt, metadata });
    }
    const maybeLast = Arr.last(page);
    if (Option.isSome(maybeLast)) await ctx.scheduler.runAfter(0, refreshWorkflowCatalog, { after: maybeLast.value.name });
  },
});

/** A separate bounded pass for abstraction and connector releases. Each unchanged version costs one small manifest. */
export const refreshCompletions = internalAction({
  args: { kind: v.optional(v.union(v.literal("abstraction"), v.literal("connector"))), after: v.optional(v.string()) },
  returns: v.null(),
  handler: async (ctx, args) => {
    if (isConvexPackageIndexerDisabled()) return;
    const kind = Option.getOrElse(Option.fromUndefinedOr(args.kind), () => "abstraction" as const);
    const after = Option.getOrElse(Option.fromUndefinedOr(args.after), () => "");
    const page = await ctx.runQuery(internal.workflowCatalogIndex.completionPage, { kind, after });
    for (const entry of page) {
      const { name } = entry;
      const sampledAt = Date.now();
      const maybeMetadata = await readNpmCompletion(name, kind, Option.fromUndefinedOr(entry.version));
      if (Option.isSome(maybeMetadata)) {
        await ctx.runMutation(internal.workflowCatalogIndex.publishCompletion, { name, sampledAt, metadata: maybeMetadata.value });
      }
    }
    const maybeLast = Arr.last(page);
    if (Option.isSome(maybeLast)) await ctx.scheduler.runAfter(0, internal.workflowCatalogSync.refreshCompletions, { kind, after: maybeLast.value.name });
    else if (kind === "abstraction") await ctx.scheduler.runAfter(0, internal.workflowCatalogSync.refreshCompletions, { kind: "connector" });
  },
});
