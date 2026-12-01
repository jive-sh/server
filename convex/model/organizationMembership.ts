import type { Doc, Id } from "../_generated/dataModel";
import type { DatabaseReader, DatabaseWriter } from "../_generated/server";

export const NOT_A_MEMBER = "This organization is unavailable to this account.";

/** Membership is authoritative; legacy ownership never bypasses a revoked membership. */
export const membershipOf = (db: DatabaseReader, organizationId: Id<"organizations">, accountId: Id<"accounts">) =>
  db.query("organizationMemberships").withIndex("by_organization_and_account", (q) => q.eq("organizationId", organizationId).eq("accountId", accountId)).unique();

export async function organizationsForMember(db: DatabaseReader, accountId: Id<"accounts">, ownerOnly = false): Promise<ReadonlyArray<Doc<"organizations">>> {
  const memberships = await db.query("organizationMemberships").withIndex("by_account", (q) => q.eq("accountId", accountId)).collect();
  const organizations = await Promise.all(memberships.filter(({ role }) => !ownerOnly || role === "owner").map(({ organizationId }) => db.get(organizationId)));
  return organizations.filter((organization): organization is Doc<"organizations"> => organization !== null).sort((a, b) => a.name.localeCompare(b.name));
}

/** Run once per legacy organization, atomically with its marker, preserving its recorded owner's access. */
export async function initializeOwnerMembership(db: DatabaseWriter, organization: Doc<"organizations">): Promise<void> {
  if (organization.membershipsInitialized === true || organization.ownerAccountId === undefined) return;
  if (await db.get(organization.ownerAccountId) === null) return;
  if (await membershipOf(db, organization._id, organization.ownerAccountId) === null) {
    await db.insert("organizationMemberships", { organizationId: organization._id, accountId: organization.ownerAccountId, role: "owner" });
  }
  await db.patch(organization._id, { membershipsInitialized: true });
}
