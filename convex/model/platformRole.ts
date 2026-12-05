import { v } from "convex/values";
import type { Doc } from "../_generated/dataModel";
import type { DatabaseReader } from "../_generated/server";

/**
 * A role an account holds on Jive itself, beside the roles it holds in organizations (`organizationMemberships`). It is
 * stored on the account record and written only by a deployment admin (production's was given by 0.61.0's deploy), so no name an
 * account has or chooses decides it. `admin` may create managed organizations, whose Convex deployment Jive pays for,
 * and is the owner a deploy records on the registered organizations (`organizations:recordRegisteredOwner`). Any
 * signed-in account may create a self-hosted organization.
 */
export const platformRole = v.literal("admin");

/** Whether this account may create a managed organization, until billing details open it to every account. */
export const mayCreateManagedOrganizations = (account: Doc<"accounts">): boolean => account.platformRole === "admin";

/** What an account that may not create a managed organization is told. */
export const MANAGED_NEEDS_BILLING = "Managed organizations need billing details, which are coming soon. Create a self-hosted organization meanwhile.";

/** Every account that holds the `admin` platform role. */
export const platformAdmins = (db: DatabaseReader): Promise<ReadonlyArray<Doc<"accounts">>> =>
  db.query("accounts").withIndex("by_platform_role", (q) => q.eq("platformRole", "admin")).collect();
