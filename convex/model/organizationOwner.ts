import { Array as Arr, Option } from "effect";
import type { Doc, Id } from "../_generated/dataModel";
import type { DatabaseReader } from "../_generated/server";
import { accountOf, liveSession } from "./sessions";
import { organizationsForMember } from "./organizationMembership";

/**
 * Who may act for an organization: an account with an explicit owner membership, decided
 * from the account of a live session, never from a handle or an id the caller passes. `organizations:create` records
 * the creating account; a deploy records the platform admin (`model/platformRole.ts`) on the registered organizations
 * (`organizations:recordRegisteredOwner`). An organization whose record names no owner belongs to no one.
 */

/** What an account is refused with that owns no organization, or not the one it acts for. */
export const NOT_THE_OWNER = "This account doesn't own this organization.";

/** The account of the live session a token opens; none when it opens none. */
export const signedInAccount = async (db: DatabaseReader, sessionToken: string): Promise<Option.Option<Doc<"accounts">>> =>
  accountOf(db, await liveSession(db, sessionToken));

/** Every organization where this account currently holds an owner membership. */
export const organizationsOwnedBy = (db: DatabaseReader, accountId: Id<"accounts">): Promise<ReadonlyArray<Doc<"organizations">>> =>
  organizationsForMember(db, accountId, true);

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
export async function ownedRepositoryNamed(
  db: DatabaseReader,
  input: {
    readonly accountId: Id<"accounts">;
    readonly owner: string;
    readonly name: string;
  },
): Promise<OwnedRepository> {
  const owned = await organizationsOwnedBy(db, input.accountId);
  if (owned.length === 0) return { status: "ownsNone" };
  const found = (
    await Promise.all(
      owned.map(async (organization) => {
        const repositories = await db
          .query("codeRepositories")
          .withIndex("by_organization", (q) => q.eq("organizationId", organization._id))
          .collect();
        return repositories
          .filter(({ owner, name }) => owner === input.owner && name === input.name)
          .map((repository) => ({ status: "found" as const, organization, repository }));
      }),
    )
  ).flat();
  if (found.length > 1) return { status: "ambiguous" };
  return Option.getOrElse(Arr.head(found), () => ({ status: "notOwned" as const }));
}

/** When `organizations:create` first existed on any deployment (0.19.0's push); no earlier row can be one it made. */
const CREATE_EXISTS_SINCE = Date.UTC(2026, 10, 29, 21, 28);

/** Whether the record names the account that made it, as every row `organizations:create` made does. */
export const namesItsCreator = (organization: Doc<"organizations">): boolean => Option.isSome(Option.fromUndefinedOr(organization.createdByAccountId));

/**
 * Whether a deploy's registration may take over this row: only one a registration made (`seeded`), or one older than
 * `organizations:create`. A row a person made names their own server and key, so adopting it under a registered name
 * would hand both to that organization's deploy job.
 */
export const maySeedAdopt = (organization: Doc<"organizations">): boolean =>
  !namesItsCreator(organization) && (Option.contains(Option.fromUndefinedOr(organization.seeded), true) || organization._creationTime < CREATE_EXISTS_SINCE);
