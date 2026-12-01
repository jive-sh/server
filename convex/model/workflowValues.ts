import { v } from "convex/values";
import type { Infer } from "convex/values";

export const workflow = v.object({
  name: v.string(),
  description: v.string(),
  version: v.string(),
  publishedAt: v.number(),
  repositoryUrl: v.union(v.string(), v.null()),
  npmUrl: v.string(),
});
export type Workflow = Infer<typeof workflow>;
