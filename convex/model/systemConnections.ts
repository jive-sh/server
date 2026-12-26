import { Option, Schema } from "effect";
import type { Doc, Id } from "../_generated/dataModel";
import type { DatabaseReader } from "../_generated/server";
import { organizationsForMember } from "./organizationMembership";

/** What a person's sign-in to a system serves: their organizations there, and how far each reaches. */

/** What one organization may do with the sign-in, and no further, whatever a grant of it names. */
export interface ConnectionUse {
  readonly organization: Doc<"organizations">["_id"];
  readonly reach: ReadonlyArray<string>;
}

/** A GitHub account's login, as it can be an organization's reach: never "*", which would reach every account. */
const GITHUB_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;

/** The GitHub accounts each owned organization reaches, from its owner binding or recorded repositories. */
export function githubUses(
  owned: ReadonlyArray<Pick<Doc<"organizations">, "_id" | "githubOwner">>,
  repositoryOwners: ReadonlyMap<Id<"organizations">, ReadonlyArray<string>> = new Map(),
): ReadonlyArray<ConnectionUse> {
  return owned.flatMap((organization) => {
    const names = Option.match(Option.fromUndefinedOr(organization.githubOwner), {
      onNone: () => Option.toArray(Option.fromUndefinedOr(repositoryOwners.get(organization._id))).flat(),
      onSome: ({ login }) => [login],
    });
    const reach = [...new Set(names.filter((name) => GITHUB_LOGIN.test(name)).map((name) => name.toLowerCase()))];
    return reach.length === 0 ? [] : [{ organization: organization._id, reach }];
  });
}

export async function githubUsesOfAccount(db: DatabaseReader, accountId: Id<"accounts">) {
  const owned = await organizationsForMember(db, accountId, true);
  const unbound = owned.filter((organization) => Option.isNone(Option.fromUndefinedOr(organization.githubOwner)));
  const byRepository = await Promise.all(
    unbound.map(async ({ _id }) => {
      const repositories = await db
        .query("codeRepositories")
        .withIndex("by_organization", (q) => q.eq("organizationId", _id))
        .collect();
      return [_id, repositories.map(({ owner }) => owner)] as const;
    }),
  );
  return { owned, uses: githubUses(owned, new Map(byRepository)) };
}

const LONGEST_BLOB = 1024;
const LONGEST_JIRA_BLOB = 4096;

const OneTimeCode = Schema.fromJsonString(
  Schema.Struct({ code: Schema.NonEmptyString, codeVerifier: Schema.NonEmptyString, redirectUri: Schema.NonEmptyString }),
);
const JiraAuthorization = Schema.fromJsonString(
  Schema.Struct({
    code: Schema.String.check(Schema.isPattern(/\S/)),
    codeVerifier: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9._~-]{43,128}$/)),
  }),
);

/** Whether the text is that JSON object, with no field beside its own. */
const isExactly = <A>(schema: Schema.Codec<A, string>, text: string): boolean =>
  Option.isSome(Schema.decodeUnknownOption(schema, { onExcessProperty: "error" })(text));

/** Whether what connect code brought is a one-time code with its verifier and nothing more: never a token. */
export const isOneTimeCode = (blob: string): boolean => blob.length <= LONGEST_BLOB && isExactly(OneTimeCode, blob);

/** Jira's extension sends an authorization code and PKCE verifier, never a token. */
export const isJiraAuthorization = (blob: string): boolean => blob.length <= LONGEST_JIRA_BLOB && isExactly(JiraAuthorization, blob);
