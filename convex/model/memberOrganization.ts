import { ConvexError } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import type { DatabaseReader } from "../_generated/server";
import { membershipOf, NOT_A_MEMBER } from "./organizationMembership";
import { NOT_SIGNED_IN } from "./sessions";

/** What a caller may do: their own membership, in the organization they name. */
export interface Membership {
  readonly account: Doc<"accounts">;
  readonly organization: Doc<"organizations">;
  readonly membershipId: Id<"organizationMemberships">;
  readonly role: Doc<"organizationMemberships">["role"];
}

/** The caller's membership, or a refusal that doesn't say whether the organization exists. */
export async function memberOf(db: DatabaseReader, input: { readonly session: Doc<"sessions"> | null; readonly name: string }): Promise<Membership> {
  const account = input.session === null ? null : await db.get(input.session.accountId);
  if (account === null) throw new ConvexError(NOT_SIGNED_IN);
  const organization = await db.query("organizations").withIndex("by_name", (q) => q.eq("name", input.name)).unique();
  const membership = organization === null ? null : await membershipOf(db, organization._id, account._id);
  if (organization === null || membership === null) throw new ConvexError(NOT_A_MEMBER);
  return { account, organization, membershipId: membership._id, role: membership.role };
}
