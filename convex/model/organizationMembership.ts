import { Array as Arr, Option } from "effect";
import type { Doc, Id } from "../_generated/dataModel";
import type { DatabaseReader, DatabaseWriter } from "../_generated/server";

export const NOT_A_MEMBER = "This organization is unavailable to this account.";

export const organizationNamed = async (db: DatabaseReader, name: string): Promise<Option.Option<Doc<"organizations">>> =>
  Option.fromNullOr(
    await db
      .query("organizations")
      .withIndex("by_name", (q) => q.eq("name", name))
      .unique(),
  );

/** The account's membership in the organization. Membership is authoritative; legacy ownership never bypasses a revoked membership. */
export const membershipIn = async (
  db: DatabaseReader,
  organizationId: Id<"organizations">,
  accountId: Id<"accounts">,
): Promise<Option.Option<Doc<"organizationMemberships">>> =>
  Option.fromNullOr(
    await db
      .query("organizationMemberships")
      .withIndex("by_organization_and_account", (q) => q.eq("organizationId", organizationId).eq("accountId", accountId))
      .unique(),
  );

/** Whether the account holds an owner membership in the organization now. */
export const isOwnerOf = async (db: DatabaseReader, organizationId: Id<"organizations">, accountId: Id<"accounts">): Promise<boolean> =>
  Option.exists(await membershipIn(db, organizationId, accountId), ({ role }) => role === "owner");

export async function organizationsForMember(db: DatabaseReader, accountId: Id<"accounts">, ownerOnly = false): Promise<ReadonlyArray<Doc<"organizations">>> {
  const memberships = await db
    .query("organizationMemberships")
    .withIndex("by_account", (q) => q.eq("accountId", accountId))
    .collect();
  const organizations = await Promise.all(
    memberships.filter(({ role }) => !ownerOnly || role === "owner").map(async ({ organizationId }) => Option.fromNullOr(await db.get(organizationId))),
  );
  return Arr.getSomes(organizations).sort((a, b) => a.name.localeCompare(b.name));
}

/** Run once per legacy organization, atomically with its marker, preserving its recorded owner's access. */
export async function initializeOwnerMembership(db: DatabaseWriter, organization: Doc<"organizations">): Promise<void> {
  const maybeOwnerId = Option.fromUndefinedOr(organization.ownerAccountId);
  if (Option.contains(Option.fromUndefinedOr(organization.membershipsInitialized), true) || Option.isNone(maybeOwnerId)) return;
  const accountId = maybeOwnerId.value;
  if (Option.isNone(Option.fromNullOr(await db.get(accountId)))) return;
  if (Option.isNone(await membershipIn(db, organization._id, accountId))) {
    await db.insert("organizationMemberships", { organizationId: organization._id, accountId, role: "owner" });
  }
  await db.patch(organization._id, { membershipsInitialized: true });
}

/** The code repository registered by both of GitHub's immutable ids. */
export const repositoryWithIds = async (db: DatabaseReader, ids: { readonly repositoryId: string; readonly repositoryOwnerId: string }) =>
  Option.fromNullOr(
    await db
      .query("codeRepositories")
      .withIndex("by_github_ids", (q) => q.eq("repositoryId", ids.repositoryId).eq("repositoryOwnerId", ids.repositoryOwnerId))
      .unique(),
  );

/** The organization bound to a GitHub account, by GitHub's immutable id of it. */
export const organizationOfGithubOwner = async (db: DatabaseReader, githubOwnerId: string) =>
  Option.fromNullOr(
    await db
      .query("organizations")
      .withIndex("by_github_owner_id", (q) => q.eq("githubOwner.id", githubOwnerId))
      .unique(),
  );
