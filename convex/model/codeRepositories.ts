import type { Doc, Id } from "../_generated/dataModel";
import type { DatabaseReader } from "../_generated/server";
import { everyDocument } from "./documents";

/** Every code repository registered to the organization. */
export const codeRepositoriesOf = (db: DatabaseReader, organizationId: Id<"organizations">): Promise<ReadonlyArray<Doc<"codeRepositories">>> =>
  everyDocument(
    db.query("codeRepositories").withIndex("by_organization", (q) => q.eq("organizationId", organizationId)),
    "code repositories in this organization",
  );
