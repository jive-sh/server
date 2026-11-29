import type { Doc } from "../_generated/dataModel";
import type { DatabaseReader } from "../_generated/server";
import { resolveSession } from "./sessions";

/**
 * Who may act for an organization. Jive records no owner yet and registration is open, so until it does one account
 * owns every organization. Decided from the account of a live session, never from a handle the caller passes; handles
 * are unique, so no later account can take this one.
 */
const OWNER_USERNAME = "fir-brick-lens";

/** What every other account is refused with. */
export const NOT_THE_OWNER = "This account doesn't own this organization.";

export type OrganizationCaller =
  | { readonly status: "owner"; readonly account: Doc<"accounts"> }
  | { readonly status: "notTheOwner" }
  | { readonly status: "notSignedIn" };

export async function organizationCallerOf(db: DatabaseReader, sessionToken: string): Promise<OrganizationCaller> {
  const session = await resolveSession(db, sessionToken);
  const account = session === null ? null : await db.get(session.accountId);
  if (account === null) return { status: "notSignedIn" };
  return account.username === OWNER_USERNAME ? { status: "owner", account } : { status: "notTheOwner" };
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
