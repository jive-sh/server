import type { Doc, Id } from "../_generated/dataModel";
import type { DatabaseReader } from "../_generated/server";
import { resolveSession } from "./sessions";

/**
 * Who may act for an organization: the account its record names as its owner (`organizations.ownerAccountId`), decided
 * from the account of a live session, never from a handle or an id the caller passes. `organizations:create` records
 * the creating account; a deploy records `REGISTERED_OWNER_USERNAME` on the registered organizations
 * (`organizations:recordRegisteredOwner`). An organization whose record names no owner belongs to no one.
 */

/**
 * The one account that may create an organization until Alex says who else may, and the owner a deploy records on the
 * registered organizations, which no one created. Handles are unique, so no later account can take it.
 */
export const REGISTERED_OWNER_USERNAME = "fir-brick-lens";

/** What an account is refused with that owns no organization, or not the one it acts for. */
export const NOT_THE_OWNER = "This account doesn't own this organization.";

/** The account of a live session, or null. */
export async function accountOfSession(db: DatabaseReader, sessionToken: string): Promise<Doc<"accounts"> | null> {
  const session = await resolveSession(db, sessionToken);
  return session === null ? null : await db.get(session.accountId);
}

/** Whether this account may create an organization. */
export const mayCreateOrganizations = (account: Doc<"accounts">): boolean => account.username === REGISTERED_OWNER_USERNAME;

/** Every organization whose record names this account as its owner. */
export const organizationsOwnedBy = (db: DatabaseReader, accountId: Id<"accounts">): Promise<ReadonlyArray<Doc<"organizations">>> =>
  db.query("organizations").withIndex("by_owner_account", (q) => q.eq("ownerAccountId", accountId)).collect();

export type OwnedRepository =
  | { readonly status: "found"; readonly organization: Doc<"organizations">; readonly repository: Doc<"codeRepositories"> }
  /** The account owns no organization at all. */
  | { readonly status: "ownsNone" }
  /** No organization the account owns has it: it is unregistered, or another account's organization has it. */
  | { readonly status: "notOwned" }
  /** Several registered repositories carry that name (one was renamed and its name reused), so none is picked. */
  | { readonly status: "ambiguous" };

/**
 * The registered code repository a person names by owner and name, looked for only in the organizations their account
 * owns, so a repository of any other organization is answered as an unregistered one is.
 */
export async function ownedRepositoryNamed(db: DatabaseReader, input: {
  readonly accountId: Id<"accounts">;
  readonly owner: string;
  readonly name: string;
}): Promise<OwnedRepository> {
  const owned = await organizationsOwnedBy(db, input.accountId);
  if (owned.length === 0) return { status: "ownsNone" };
  const found = (await Promise.all(owned.map(async (organization) => {
    const repositories = await db.query("codeRepositories").withIndex("by_organization", (q) => q.eq("organizationId", organization._id)).collect();
    return repositories
      .filter(({ owner, name }) => owner === input.owner && name === input.name)
      .map((repository) => ({ status: "found" as const, organization, repository }));
  }))).flat();
  if (found.length > 1) return { status: "ambiguous" };
  return found[0] ?? { status: "notOwned" };
}

/** When `organizations:create` first existed on any deployment (0.19.0's push); no earlier row can be one it made. */
const CREATE_EXISTS_SINCE = Date.UTC(2026, 10, 29, 21, 28);

/**
 * Whether a deploy's registration may take over this row: only one a registration made (`seeded`), or one older than
 * `organizations:create`. A row a person made names their own server and key, so adopting it under a registered name
 * would hand both to that organization's deploy job.
 */
export const maySeedAdopt = (organization: Doc<"organizations">): boolean =>
  organization.createdByAccountId === undefined && (organization.seeded === true || organization._creationTime < CREATE_EXISTS_SINCE);
