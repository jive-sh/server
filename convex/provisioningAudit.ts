import { v, type Infer } from "convex/values";
import { Option, Schema } from "effect";
import { internal } from "./_generated/api";
import { internalAction, internalQuery } from "./_generated/server";
import { installedImplementation, provisionableKind } from "./model/resourceKinds";

const pageSize = 128;

const pageResult = v.object({
  checked: v.number(),
  cursor: v.union(v.string(), v.null()),
  invalid: v.array(v.object({ kind: v.string(), implementation: v.string() })),
});

/** Where a page starts, as Convex and these two functions pass it: null for the first page, and after the last. */
const Cursor = Schema.OptionFromNullOr(Schema.String);
const encodeCursor = Schema.encodeSync(Schema.Struct({ cursor: Cursor }));

const isInstalled = ({ kind, implementation }: { readonly kind: string; readonly implementation: string }): boolean =>
  Option.isSome(Option.flatMap(provisionableKind(kind), (resource) => installedImplementation(resource, implementation)));

export const inspectPage = internalQuery({
  args: { cursor: v.union(v.string(), v.null()) },
  returns: pageResult,
  handler: async ({ db }, start) => {
    const page = await db
      .query("resourceImplementations")
      .withIndex("by_creation_time")
      .paginate({ ...start, numItems: pageSize });
    const invalid = page.page.filter((row) => !isInstalled(row)).map(({ kind, implementation }) => ({ kind, implementation }));
    return { checked: page.page.length, ...encodeCursor({ cursor: page.isDone ? Option.none() : Option.some(page.continueCursor) }), invalid };
  },
});

const auditResult = v.object({ checkedProvisioningRows: v.number(), invalidProvisioningRows: v.number() });

export const afterDeploy = internalAction({
  args: { sourceCommitSha: v.string(), environment: v.string() },
  returns: auditResult,
  handler: async (ctx): Promise<Infer<typeof auditResult>> => {
    const invalidValues = new Map<string, number>();
    let checkedProvisioningRows = 0;
    let invalidProvisioningRows = 0;
    let maybeCursor: Option.Option<string> = Option.none();
    do {
      const page: Infer<typeof pageResult> = await ctx.runQuery(internal.provisioningAudit.inspectPage, encodeCursor({ cursor: maybeCursor }));
      checkedProvisioningRows += page.checked;
      invalidProvisioningRows += page.invalid.length;
      for (const { kind, implementation } of page.invalid) {
        const value = JSON.stringify(implementation) + " for kind " + JSON.stringify(kind);
        invalidValues.set(value, Option.getOrElse(Option.fromUndefinedOr(invalidValues.get(value)), () => 0) + 1);
      }
      maybeCursor = Option.fromNullOr(page.cursor);
    } while (Option.isSome(maybeCursor));

    if (invalidProvisioningRows > 0) {
      const details = [...invalidValues].sort(([a], [b]) => (a < b ? -1 : 1)).map(([value, count]) => value + " (count " + count + ")");
      throw new Error(
        invalidProvisioningRows +
          " of " +
          checkedProvisioningRows +
          " provisioning rows refer to implementations unavailable for their kind.\n" +
          details.join("\n"),
      );
    }
    return { checkedProvisioningRows, invalidProvisioningRows };
  },
});
