import { ConvexError, v } from "convex/values";
import { Option } from "effect";
import { components, internal } from "./_generated/api";
import { action, internalMutation, internalQuery, query, type DatabaseReader } from "./_generated/server";
import { NOT_THE_OWNER, ownedRepositoryNamed, signedInAccount } from "./model/organizationOwner";
import { notSignedIn } from "./model/sessions";

/**
 * The state of the organization's npm connection, for a live Jive session that names a registered code repository.
 * The token itself is sealed in the accountKeys component, one per organization, connector `npm`, and no person's
 * session reads or replaces it: a deploy job gets it from `connectorCredentials:issue`, and a deployment admin stores it
 * (`connections.ts`). `token` and `save`, which let any Jive account read or replace any organization's token, were
 * removed in 0.18.0; nothing called them.
 */

const NOT_REGISTERED = "This repository is not registered to an organization this account owns.";
const AMBIGUOUS = "Several registered repositories have this name.";

const repositoryArgs = {
  sessionToken: v.string(),
  repositoryOwner: v.string(),
  repositoryName: v.string(),
};

/** Whether this organization's npm connection has a token, and whether npm has accepted the signing passkey. */
export const status = query({
  args: repositoryArgs,
  returns: v.object({ hasToken: v.boolean(), passkeyRegistered: v.boolean() }),
  handler: async (ctx, args) => {
    const { organizationId } = Option.getOrThrowWith(Option.fromNullOr(await ctx.runQuery(internal.npmSessions.callerForRepository, args)), notSignedIn);
    return await ctx.runQuery(components.accountKeys.npmConnection.status, { organizationId });
  },
});

/** Records that npm accepted the organization's signing passkey, so later publishes do not open a browser. */
export const markPasskeyRegistered = action({
  args: repositoryArgs,
  returns: v.null(),
  handler: async (ctx, repository) => {
    await ctx.runMutation(internal.npmSessions.markForRepository, repository);
  },
});

/** Authorization and the component write share one mutation transaction, so revocation cannot intervene. */
export const markForRepository = internalMutation({
  args: repositoryArgs,
  returns: v.null(),
  handler: async (ctx, repository) => {
    const { organizationId } = Option.getOrThrowWith(await callerOf(ctx.db, repository), notSignedIn);
    await ctx.runMutation(components.accountKeys.npmConnection.markRegistered, { organizationId });
  },
});

/**
 * The signed-in account and the organization that owns this code repository; none when the session is not live.
 * Refuses an account that doesn't own the organization (`model/organizationOwner.ts`).
 * A repository that isn't registered to one the account owns is a setup failure, not a dead session.
 */
async function callerOf(
  db: DatabaseReader,
  { sessionToken, repositoryOwner, repositoryName }: { readonly sessionToken: string; readonly repositoryOwner: string; readonly repositoryName: string },
) {
  // The repository is looked up only in the account's own organizations: every caller of this acts for the organization.
  const maybeAccount = await signedInAccount(db, sessionToken);
  if (Option.isNone(maybeAccount)) return Option.none();
  const accountId = maybeAccount.value._id;
  const found = await ownedRepositoryNamed(db, { accountId, owner: repositoryOwner, name: repositoryName });
  switch (found.status) {
    case "ownsNone":
      throw new ConvexError(NOT_THE_OWNER);
    case "notOwned":
      throw new ConvexError(NOT_REGISTERED);
    case "ambiguous":
      throw new ConvexError(AMBIGUOUS);
    case "found":
      return Option.some({ organizationId: found.organization._id, accountId });
  }
}

export const callerForRepository = internalQuery({
  args: repositoryArgs,
  returns: v.union(v.null(), v.object({ organizationId: v.string(), accountId: v.string() })),
  handler: async (ctx, repository) => Option.match(await callerOf(ctx.db, repository), { onNone: () => {}, onSome: (caller) => caller }),
});
