import { v } from "convex/values";
import { Option } from "effect";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { internalMutation, type DatabaseWriter } from "./_generated/server";
import { usernameFor } from "./model/naming";
import { organizationNamed, organizationOfGithubOwner, repositoryWithIds } from "./model/organizationMembership";
import { isUsernameTaken } from "./model/usernames";
import { maySeedAdopt } from "./model/organizationOwner";

/** The organization of that name, made when there is none. Never takes over one a person made. */
async function registeredOrganization(db: DatabaseWriter, name: string): Promise<Id<"organizations">> {
  const maybeExisting = await organizationNamed(db, name);
  if (Option.isNone(maybeExisting)) return await db.insert("organizations", { name, seeded: true });
  if (!maySeedAdopt(maybeExisting.value)) throw new Error(`the organization ${name} was created by a person, so no registration adopts it`);
  return maybeExisting.value._id;
}

/**
 * Registers one organization and one GitHub repository by hand with `convex run seed:organizationWithRepository`.
 * Idempotent: an existing organization of that name, and a repository already registered by the same ids, are reused.
 */
export const organizationWithRepository = internalMutation({
  args: {
    organizationName: v.string(),
    repository: v.object({ repositoryId: v.string(), repositoryOwnerId: v.string(), owner: v.string(), name: v.string() }),
  },
  returns: v.object({ organizationId: v.id("organizations"), codeRepositoryId: v.id("codeRepositories") }),
  handler: async (ctx, { organizationName, repository }) => {
    const organizationId = await registeredOrganization(ctx.db, organizationName);
    const maybeRepository = await repositoryWithIds(ctx.db, repository);
    if (Option.isNone(maybeRepository)) return { organizationId, codeRepositoryId: await ctx.db.insert("codeRepositories", { organizationId, ...repository }) };
    if (maybeRepository.value.organizationId !== organizationId) {
      throw new Error(`${repository.owner}/${repository.name} is already registered to another organization`);
    }
    return { organizationId, codeRepositoryId: maybeRepository.value._id };
  },
});

/**
 * Scaffolding like `organizationWithRepository`: an organization by name, bound to `githubOwner` when given, so every
 * repository that GitHub account owns joins it on its pipeline's first sign-in. Idempotent: an existing organization of
 * that name is reused and rebound. Refuses a GitHub account already bound to another organization.
 */
export const organization = internalMutation({
  args: { organizationName: v.string(), githubOwner: v.optional(v.object({ id: v.string(), login: v.string() })) },
  returns: v.id("organizations"),
  handler: async (ctx, { organizationName, ...binding }) => {
    const organizationId = await registeredOrganization(ctx.db, organizationName);
    const maybeOwner = Option.fromUndefinedOr(binding.githubOwner);
    if (Option.isSome(maybeOwner)) {
      const githubOwner = maybeOwner.value;
      const maybeOther = Option.filter(await organizationOfGithubOwner(ctx.db, githubOwner.id), ({ _id }) => _id !== organizationId);
      if (Option.isSome(maybeOther)) throw new Error(`the GitHub account ${githubOwner.login} is already bound to the organization ${maybeOther.value.name}`);
      await ctx.db.patch(organizationId, { githubOwner });
    }
    return organizationId;
  },
});

/**
 * One-off bootstrap, run once on production with `convex run seed:accountWithPasskey` (2026-11-01): the account for
 * a passkey that already exists with relying party `jive.sh`, copied from skill-sync-service's `credentials` table
 * (its credential id and COSE public key, neither secret), so its owner signs in to Jive with the passkey they
 * have. `webAuthnUserId` names the account (its handle is derived from it); skill-sync registered the passkey under
 * the user handle "owner", which signing in never reads. Idempotent: a passkey already imported is left alone.
 */
export const accountWithPasskey = internalMutation({
  args: { webAuthnUserId: v.string(), credentialId: v.string(), publicKey: v.string(), passkeyCreatedAt: v.number() },
  returns: v.object({ username: v.string(), created: v.boolean() }),
  handler: async (ctx, { webAuthnUserId, credentialId, publicKey, passkeyCreatedAt }) => {
    const maybeExisting = Option.fromNullOr(
      await ctx.db
        .query("passkeys")
        .withIndex("by_credential_id", (q) => q.eq("credentialId", credentialId))
        .unique(),
    );
    if (Option.isSome(maybeExisting)) {
      const maybeAccount = Option.fromNullOr(await ctx.db.get(maybeExisting.value.accountId));
      // The answer has no way to say the passkey's account is gone but an empty name.
      return { username: Option.match(maybeAccount, { onNone: () => "", onSome: ({ username }) => username }), created: false };
    }
    const username = usernameFor(webAuthnUserId);
    if (await isUsernameTaken(ctx.db, username)) {
      throw new Error(`the handle ${username} is taken; pass another webAuthnUserId`);
    }
    const accountId = await ctx.db.insert("accounts", { username, webAuthnUserId, createdAt: Date.now() });
    await ctx.db.insert("passkeys", { accountId, credentialId, publicKey, createdAt: passkeyCreatedAt });
    // Every account has its SSH key; a mutation cannot create one, so it is scheduled.
    await ctx.scheduler.runAfter(0, internal.ssh.ensureKey, { accountId });
    return { username, created: true };
  },
});
