import { v, type Infer } from "convex/values";

import { completionField } from "./completionIndex";

const resourceDeclaration = v.object({ name: v.string(), provider: v.string(), type: v.string() });
const publishedWorkflow = v.object({ name: v.string(), resources: v.array(resourceDeclaration), inputs: v.optional(v.array(completionField)) });

export const publishedWorkflowMetadata = v.union(
  v.object({ status: v.literal("ready"), version: v.string(), workflows: v.array(publishedWorkflow) }),
  v.object({ status: v.literal("unavailable"), version: v.union(v.string(), v.null()) }),
);
export type PublishedWorkflowMetadata = Infer<typeof publishedWorkflowMetadata>;

const catalogResource = v.object({
  ...resourceDeclaration.fields,
  connectorPresent: v.boolean(),
  binding: v.union(v.null(), v.object({ connectionId: v.string(), resourceId: v.string(), resourceName: v.string() })),
});
export const workflowCatalog = v.object({
  canManage: v.boolean(),
  packages: v.array(
    v.object({
      name: v.string(),
      npmUrl: v.string(),
      status: v.union(v.literal("pending"), v.literal("unavailable"), v.literal("ready")),
      version: v.union(v.string(), v.null()),
      workflows: v.array(v.object({ name: v.string(), resources: v.array(catalogResource) })),
    }),
  ),
});
