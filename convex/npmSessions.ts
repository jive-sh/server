import { ConvexError, v } from "convex/values";
import { components, internal } from "./_generated/api";
import { action, internalQuery, query } from "./_generated/server";
import { accountOfSession, NOT_THE_OWNER, ownedRepositoryNamed } from "./model/organizationOwner";
import { NOT_SIGNED_IN } from "./model/sessions";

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
    const caller = await ctx.runQuery(internal.npmSessions.callerForRepository, args);
    if (caller === null) throw new ConvexError(NOT_SIGNED_IN);
    return await ctx.runQuery(components.accountKeys.npmConnection.status, { organizationId: caller.organizationId });
  },
});

/** Records that npm accepted the organization's signing passkey, so later publishes do not open a browser. */
export const markPasskeyRegistered = action({
  args: repositoryArgs,
  returns: v.null(),
  handler: async (ctx, repository) => {
    const caller = await ctx.runQuery(internal.npmSessions.callerForRepository, repository);
    if (caller === null) throw new ConvexError(NOT_SIGNED_IN);
    await ctx.runMutation(components.accountKeys.npmConnection.markRegistered, { organizationId: caller.organizationId });
    return null;
  },
});

/**
 * The signed-in account and the organization that owns this code repository, or null when the session is not live.
 * Refuses an account that doesn't own the organization (`model/organizationOwner.ts`).
 * A repository that isn't registered to one the account owns is a setup failure, not a dead session.
 */
export const callerForRepository = internalQuery({
  args: repositoryArgs,
  returns: v.union(v.null(), v.object({ organizationId: v.string(), accountId: v.string() })),
  handler: async (ctx, { sessionToken, repositoryOwner, repositoryName }) => {
    // The repository is looked up only in the account's own organizations: every caller of this acts for the organization.
    const account = await accountOfSession(ctx.db, sessionToken);
    if (account === null) return null;
    const found = await ownedRepositoryNamed(ctx.db, { accountId: account._id, owner: repositoryOwner, name: repositoryName });
    switch (found.status) {
      case "ownsNone":
        throw new ConvexError(NOT_THE_OWNER);
      case "notOwned":
        throw new ConvexError(NOT_REGISTERED);
      case "ambiguous":
        throw new ConvexError(AMBIGUOUS);
      case "found":
        return { organizationId: found.organization._id, accountId: account._id };
    }
  },
});
