import { makeFunctionReference } from "convex/server";
import type { PublishedWorkflowMetadata } from "./workflowCatalog";

export const refreshWorkflowCatalog = makeFunctionReference<"action", { after?: string }, null>("workflowCatalogSync:refresh");
export const workflowCatalogPage = makeFunctionReference<"query", { after: string }, Array<{
  name: string; metadata?: PublishedWorkflowMetadata;
}>>("workflowCatalogIndex:page");
export const publishWorkflowMetadata = makeFunctionReference<"mutation", {
  name: string; sampledAt: number; metadata: PublishedWorkflowMetadata;
}, null>("workflowCatalogIndex:publish");
