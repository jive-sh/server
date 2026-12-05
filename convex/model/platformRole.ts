import { v } from "convex/values";
import type { Doc } from "../_generated/dataModel";
import type { DatabaseReader } from "../_generated/server";

/**
 * A role an account holds on Jive itself, beside the roles it holds in organizations (`organizationMemberships`). It is
 * stored on the account record and set only by a deployment admin's mutation (`platformRoles.ts`), so no name an
 * account has or chooses decides it. `admin` may create organizations, and is the owner a deploy records on the
 * registered organizations (`organizations:recordRegisteredOwner`).
 */
export const platformRole = v.literal("admin");

/** Whether this account may create an organization. */
export const mayCreateOrganizations = (account: Doc<"accounts">): boolean => account.platformRole === "admin";

/** Every account that holds the `admin` platform role. */
export const platformAdmins = (db: DatabaseReader): Promise<ReadonlyArray<Doc<"accounts">>> =>
  db.query("accounts").withIndex("by_platform_role", (q) => q.eq("platformRole", "admin")).collect();
