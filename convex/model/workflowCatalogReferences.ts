import { internal } from "../_generated/api";

/** The calls the workflow catalog's refresh is made of, by what each does. */
export const refreshWorkflowCatalog = internal.workflowCatalogSync.refresh;
export const workflowCatalogPage = internal.workflowCatalogIndex.page;
export const publishWorkflowMetadata = internal.workflowCatalogIndex.publish;
