import { completionIdentifier, completionMetadata } from "./model/completionIndex";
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

/** Only npm packages are public. Never serialize the organization-specific workflow catalog or a connector's accounts. */
export const completionIndex = internalQuery({
  args: {},
  returns: v.string(),
  handler: async ({ db }) => {
    const rows = await db.query("publicPackageNames").withIndex("by_name").take(2048);
    const packages = [];
    for (const row of rows) {
      const { name, kind } = row;
      if (kind === "workflow") {
        const maybeMetadata = Option.map(Option.fromUndefinedOr(row.workflowMetadata), (entry) => entry.value);
        if (Option.isNone(maybeMetadata) || maybeMetadata.value.status !== "ready") continue;
        const metadata = maybeMetadata.value;
        const workflows = metadata.workflows
          .filter(({ name }) => completionIdentifier(name))
          .map((workflow) => ({ name: workflow.name, inputs: Option.getOrElse(Option.fromUndefinedOr(workflow.inputs), () => []) }));
        packages.push({ name, kind, version: metadata.version, workflows });
      } else {
        const maybeCompletion = Option.map(Option.fromUndefinedOr(row.completionMetadata), (entry) => entry.value);
        if (Option.isSome(maybeCompletion) && maybeCompletion.value.kind === kind) packages.push({ name, ...maybeCompletion.value });
      }
    }
    return JSON.stringify({ format: 1, packages });
  },
});

export const completionPage = internalQuery({
  args: { kind: v.union(v.literal("abstraction"), v.literal("connector")), after: v.string() },
  returns: v.array(v.object({ name: v.string(), version: v.optional(v.string()) })),
  handler: async ({ db }, { kind, after }) => {
    const entries = await db
      .query("publicPackageNames")
      .withIndex("by_kind_and_name", (q) => q.eq("kind", kind).gt("name", after))
      .take(5);
    return entries.map((row) => ({
      name: row.name,
      ...optionalField(
        "version",
        Option.map(Option.fromUndefinedOr(row.completionMetadata), (entry) => entry.value.version),
      ),
    }));
  },
});

export const publishCompletion = internalMutation({
  args: { name: v.string(), sampledAt: v.number(), metadata: completionMetadata },
  returns: v.null(),
  handler: async ({ db }, { name, sampledAt, metadata }) => {
    const maybeRow = Option.fromNullOr(
      await db
        .query("publicPackageNames")
        .withIndex("by_name", (q) => q.eq("name", name))
        .unique(),
    );
    if (Option.isNone(maybeRow)) return;
    const row = maybeRow.value;
    if (row.kind !== "abstraction" && row.kind !== "connector") return;
    if (Option.exists(Option.fromUndefinedOr(row.completionMetadata), (stored) => stored.sampledAt >= sampledAt)) return;
    if (metadata.kind !== "unavailable" && row.kind !== metadata.kind) return;
    if (
      Option.exists(
        Option.fromUndefinedOr(row.completionMetadata),
        (stored) => stored.value.kind === metadata.kind && stored.value.version === metadata.version,
      )
    )
      return;
    if (JSON.stringify(metadata).length > 32_768) return;
    await db.patch(row._id, { completionMetadata: { sampledAt, value: metadata } });
  },
});
