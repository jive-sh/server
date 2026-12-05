import { v, type Infer } from "convex/values";
import type { Doc } from "../_generated/dataModel";
import type { DatabaseReader } from "../_generated/server";

/**
 * Billing details before a managed organization (design: `billing-before-organizations.md`). A managed organization
 * gets a Convex deployment in Jive's team, which Jive pays for, so an account other than a platform admin may create one
 * only once it has billing details on file. The card itself, the payment provider's customer and every credential stay
 * with Jive's billing organization (`BILLING_ORGANIZATION`), never on this server. This server keeps only what its own
 * gate reads: each account's billing status as that organization last reported it (`POST /billing-status`), and the
 * platform setting that turns the requirement on.
 */

/**
 * - `cardOnFile`: a saved payment method the provider can charge later.
 * - `paymentFailed`: a charge to that method failed, and no newer method has replaced it.
 * - `none`: the account removed its payment method.
 */
export const billingStatus = v.union(v.literal("cardOnFile"), v.literal("paymentFailed"), v.literal("none"));
export type BillingStatus = Infer<typeof billingStatus>;

/**
 * An account's billing status with the time the provider recorded the change that set it, so a report delivered late
 * never overwrites a newer one.
 */
export const accountBilling = v.object({ status: billingStatus, changedAt: v.number() });

/** Whether an account may create a managed organization, and if not, why. Any signed-in account may create a self-hosted one. */
export const managedCreation = v.union(
  v.object({ status: v.literal("allowed") }),
  /** Billing details aren't required yet (the platform setting is off), so only a platform admin may. */
  v.object({ status: v.literal("comingSoon") }),
  v.object({ status: v.literal("needsBilling") }),
  v.object({ status: v.literal("paymentFailed") }),
);
export type ManagedCreation = Infer<typeof managedCreation>;

/** Whether managed organizations need billing details. Off until a deployment admin turns it on (`billing:setManagedOrganizationsNeedBilling`). */
export const managedOrganizationsNeedBilling = async (db: DatabaseReader): Promise<boolean> =>
  (await db.query("platformSettings").first())?.managedOrganizationsNeedBilling === true;

export const managedCreationOf = async (db: DatabaseReader, account: Doc<"accounts">): Promise<ManagedCreation> => {
  if (account.platformRole === "admin") return { status: "allowed" };
  if (!await managedOrganizationsNeedBilling(db)) return { status: "comingSoon" };
  switch (account.billing?.status) {
    case "cardOnFile": return { status: "allowed" };
    case "paymentFailed": return { status: "paymentFailed" };
    default: return { status: "needsBilling" };
  }
};

/** What an account is told when it may not create a managed organization. */
export const MANAGED_REFUSALS: Readonly<Record<Exclude<ManagedCreation["status"], "allowed">, string>> = {
  comingSoon: "Managed organizations need billing details, which are coming soon. Create a self-hosted organization meanwhile.",
  needsBilling: "Add billing details to create a managed organization.",
  paymentFailed: "Your last payment failed. Update your billing details to create a managed organization.",
};

/** The refusal for a managed creation that isn't allowed, or null when it is. */
export const managedRefusalOf = (creation: ManagedCreation): string | null =>
  creation.status === "allowed" ? null : MANAGED_REFUSALS[creation.status];

/**
 * The refusal for this account's managed creation of `name`, or null when it may go on. The gate decides when Jive starts
 * paying, which is when the project is claimed (`organizationCreations:claim`). Once this account's reservation of the
 * name has claimed its project, the account finishes that creation whatever its billing status or the setting have become
 * since, so a change mid-creation never leaves a server in Jive's team that no organization owns.
 */
export const managedRefusalFor = async (db: DatabaseReader, input: { readonly account: Doc<"accounts">; readonly name: string }): Promise<string | null> => {
  const reservation = await db.query("organizationCreations").withIndex("by_name", (q) => q.eq("name", input.name)).unique();
  if (reservation !== null && reservation.accountId === input.account._id && reservation.projectRequested) return null;
  return managedRefusalOf(await managedCreationOf(db, input.account));
};
