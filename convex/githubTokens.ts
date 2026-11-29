import { v } from "convex/values";
import { internal } from "./_generated/api";
import { action } from "./_generated/server";
import { NOT_SIGNED_IN } from "./model/sessions";
import { READ_CHECKS_PERMISSIONS, authorizeGithubReader, mintRepositoryToken } from "./model/githubConnector";

/**
 * `githubTokens:forReading`: a worker on a machine signed in to Jive (its account's session, which each call extends)
 * gets a token that reads one repository's check runs and Actions runs, and nothing else, for an hour: minted from Jive's
 * GitHub App's installation on the repository's GitHub organization, for an account `GITHUB_READERS` lets read that
 * organization's repositories (`model/githubConnector.ts`). The worker asks again before the hour is up.
 */
export const forReading = action({
  args: { sessionToken: v.string(), repository: v.string() },
  returns: v.union(
    /** `token` is secret: the caller never logs it. */
    v.object({ status: v.literal("issued"), token: v.string(), expiresAt: v.string() }),
    v.object({ status: v.literal("refused"), reason: v.string() }),
  ),
  handler: async (ctx, { sessionToken, repository }) => {
    const caller = await ctx.runMutation(internal.ssh.caller, { sessionToken });
    if (caller === null) return { status: "refused" as const, reason: NOT_SIGNED_IN };
    const [owner, name, ...rest] = repository.split("/");
    if (owner === undefined || owner === "" || name === undefined || name === "" || rest.length > 0) {
      return { status: "refused" as const, reason: `"${repository}" is not a repository's owner/name` };
    }
    const minted = await mintRepositoryToken(ctx, {
      owner,
      name,
      permissions: READ_CHECKS_PERMISSIONS,
      authorizeOwner: (account) => authorizeGithubReader({ username: caller.username, githubOwnerId: account.id, githubOwnerLogin: account.login }),
    });
    console.log(`a read token for ${owner}/${name} to the account ${caller.username}: ${minted.status}${minted.status === "refused" ? ` (${minted.reason})` : ""}`);
    if (minted.status === "refused") return minted;
    return { status: "issued" as const, token: minted.token.token, expiresAt: minted.token.expiresAt };
  },
});
