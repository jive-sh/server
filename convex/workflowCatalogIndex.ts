import { v } from "convex/values";
import { Option } from "effect";
import { internalMutation, internalQuery } from "./_generated/server";
import { optionalField } from "./model/optionalField";
import { publishedWorkflowMetadata } from "./model/workflowCatalog";

export const page = internalQuery({
  args: { after: v.string() },
  returns: v.array(v.object({ name: v.string(), metadata: v.optional(publishedWorkflowMetadata) })),
  handler: async ({ db }, { after }) => {
    const rows = await db
      .query("publicPackageNames")
      .withIndex("by_kind_and_name", (q) => q.eq("kind", "workflow").gt("name", after))
      .take(5);
    return rows.map((row) => ({
      name: row.name,
      ...optionalField(
        "metadata",
        Option.map(Option.fromUndefinedOr(row.workflowMetadata), ({ value }) => value),
      ),
    }));
  },
});

export const publish = internalMutation({
  args: { name: v.string(), sampledAt: v.number(), metadata: publishedWorkflowMetadata },
  returns: v.null(),
  handler: async ({ db }, { name, sampledAt, metadata }) => {
    const maybeRow = Option.filter(
      Option.fromNullOr(
        await db
          .query("publicPackageNames")
          .withIndex("by_name", (q) => q.eq("name", name))
          .unique(),
      ),
      (row) => row.kind === "workflow" && !Option.exists(Option.fromUndefinedOr(row.workflowMetadata), (stored) => stored.sampledAt >= sampledAt),
    );
    if (Option.isSome(maybeRow)) await db.patch(maybeRow.value._id, { workflowMetadata: { sampledAt, value: metadata } });
  },
});
