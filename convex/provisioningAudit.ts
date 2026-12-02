import { v } from "convex/values";
import { internal } from "./_generated/api";
import { internalAction, internalQuery } from "./_generated/server";
import { resourceKindNamed } from "./model/resourceKinds";

const pageSize = 128;

const pageResult = v.object({
  checked: v.number(),
  cursor: v.union(v.string(), v.null()),
  invalid: v.array(v.object({ kind: v.string(), implementation: v.string() })),
});

export const inspectPage = internalQuery({
  args: { cursor: v.union(v.string(), v.null()) },
  returns: pageResult,
  handler: async ({ db }, { cursor }) => {
    const page = await db.query("resourceImplementations").paginate({ cursor, numItems: pageSize });
    const invalid = [];
    for (const { kind, implementation } of page.page) {
      const resource = resourceKindNamed(kind);
      if (!resource?.implementations.some(({ packageName }) => packageName === implementation)) {
        invalid.push({ kind, implementation });
      }
    }
    return { checked: page.page.length, cursor: page.isDone ? null : page.continueCursor, invalid };
  },
});

const auditResult = v.object({ checkedProvisioningRows: v.number(), invalidProvisioningRows: v.number() });

export const afterDeploy = internalAction({
  args: { sourceCommitSha: v.string(), environment: v.string() },
  returns: auditResult,
  handler: async (ctx): Promise<typeof auditResult.type> => {
    const invalidValues = new Map<string, number>();
    let checkedProvisioningRows = 0;
    let invalidProvisioningRows = 0;
    let cursor: string | null = null;
    do {
      const page: typeof pageResult.type = await ctx.runQuery(internal.provisioningAudit.inspectPage, { cursor });
      checkedProvisioningRows += page.checked;
      invalidProvisioningRows += page.invalid.length;
      for (const { kind, implementation } of page.invalid) {
        const value = JSON.stringify(implementation) + " for kind " + JSON.stringify(kind);
        invalidValues.set(value, (invalidValues.get(value) ?? 0) + 1);
      }
      cursor = page.cursor;
    } while (cursor !== null);

    if (invalidProvisioningRows > 0) {
      const details = [...invalidValues.keys()].sort().map((value) => value + " (count " + invalidValues.get(value) + ")");
      throw new Error(invalidProvisioningRows + " of " + checkedProvisioningRows +
        " provisioning rows refer to implementations unavailable for their kind.\n" + details.join("\n"));
    }
    return { checkedProvisioningRows, invalidProvisioningRows };
  },
});
