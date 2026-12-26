import { ConvexError } from "convex/values";
import { Option } from "effect";
import type { Doc } from "../_generated/dataModel";
import type { DatabaseReader } from "../_generated/server";
import { membershipIn, NOT_A_MEMBER, organizationNamed } from "./organizationMembership";
import { accountOf, notSignedIn } from "./sessions";

/** What a caller may do: their own membership, in the organization they name. */
export interface Membership {
  readonly account: Doc<"accounts">;
  readonly organization: Doc<"organizations">;
  readonly role: Doc<"organizationMemberships">["role"];
}

const notAMember = () => new ConvexError(NOT_A_MEMBER);

/** The caller's membership, or a refusal that doesn't say whether the organization exists. */
export async function memberOf(
  db: DatabaseReader,
  input: { readonly maybeSession: Option.Option<Doc<"sessions">>; readonly name: string },
): Promise<Membership> {
  const account = Option.getOrThrowWith(await accountOf(db, input.maybeSession), notSignedIn);
  const organization = Option.getOrThrowWith(await organizationNamed(db, input.name), notAMember);
  const { role } = Option.getOrThrowWith(await membershipIn(db, organization._id, account._id), notAMember);
  return { account, organization, role };
}
