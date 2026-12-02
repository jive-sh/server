import { v } from "convex/values";
import { internal } from "./_generated/api";
import { internalAction, internalMutation } from "./_generated/server";
import { canonicalResourceImplementation } from "./model/resourceKinds";

export const renameBatch = internalMutation({
  args: { cursor: v.union(v.string(), v.null()) },
  returns: v.object({ renamed: v.number(), nextCursor: v.union(v.string(), v.null()) }),
  handler: async ({ db }, { cursor }) => {
    const { page, isDone, continueCursor } = await db.query("resourceImplementations").paginate({ cursor, numItems: 64 });
    let renamed = 0;
    for (const record of page) {
      const implementation = canonicalResourceImplementation(record);
      if (implementation === record.implementation) continue;
      await db.patch("resourceImplementations", record._id, { implementation });
      renamed++;
    }
    return { renamed, nextCursor: isDone ? null : continueCursor };
  },
});

export const afterDeploy = internalAction({
  args: { sourceCommitSha: v.string(), environment: v.string() },
  returns: v.object({ renamed: v.number() }),
  handler: async (ctx): Promise<{ renamed: number }> => {
    let cursor: string | null = null;
    let renamed = 0;
    do {
      const batch: { renamed: number; nextCursor: string | null } =
        await ctx.runMutation(internal.resourceImplementationMigration.renameBatch, { cursor });
      renamed += batch.renamed;
      cursor = batch.nextCursor;
    } while (cursor !== null);
    return { renamed };
  },
});
