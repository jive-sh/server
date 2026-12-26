import { v } from "convex/values";
import { Option, Struct } from "effect";
import { connectorSignInIdentityArgs, pollSignIn, startSignIn } from "./connectorSignIns";
import { connectorInputs, signInResult } from "./model/connectorSignInContract";
import { components, internal } from "./_generated/api";
import { action, internalAction, internalMutation, internalQuery, query } from "./_generated/server";
import { signedInAccount } from "./model/organizationOwner";
import { isOwnerOf, organizationNamed } from "./model/organizationMembership";
import { accountOf, extendedSession, NOT_SIGNED_IN } from "./model/sessions";
import { githubUsesOfAccount, isJiraAuthorization, isOneTimeCode } from "./model/systemConnections";
import { mintSecret, sha256Hex } from "./model/tokens";

/**
 * The older npm credential path is used by the server's registered organizations. The generic sign-in
 * uses the npm connector directly for organizations without a legacy credential.
 *
 * A deployment admin can still rotate a legacy credential through a single-use request. No client can read it back.
 */

/** How long a connection request can be redeemed. */
const REQUEST_MS = 5 * 60 * 1000;

/**
 * Issues a request to connect the organization's npm account: a random id, of which only the SHA-256 is stored,
 * redeemable once within 5 minutes, and the deployment URL to redeem it at. An action, because only actions get
 * real randomness; queries and mutations are deterministic.
 */
export const openNpmConnectionRequest = internalAction({
  args: { organizationName: v.string() },
  returns: v.object({ requestId: v.string(), deploymentUrl: v.string() }),
  handler: async (ctx, { organizationName }) => {
    const deploymentUrl = Option.getOrThrowWith(
      Option.fromUndefinedOr(process.env["CONVEX_CLOUD_URL"]),
      () => new Error("CONVEX_CLOUD_URL is not set on this deployment"),
    );
    const requestId = mintSecret("");
    await ctx.runMutation(internal.connections.storeNpmConnectionRequest, { organizationName, requestHash: await sha256Hex(requestId) });
    return { requestId, deploymentUrl };
  },
});

export const storeNpmConnectionRequest = internalMutation({
  args: { organizationName: v.string(), requestHash: v.string() },
  returns: v.null(),
  handler: async (ctx, { organizationName, requestHash }) => {
    const organization = Option.getOrThrowWith(
      await organizationNamed(ctx.db, organizationName),
      () => new Error(`no organization is named ${organizationName}`),
    );
    await ctx.db.insert("connectionRequests", { organizationId: organization._id, connector: "npm", requestHash, expiresAt: Date.now() + REQUEST_MS });
  },
});

/** Deletes the request whatever its state, and returns its organization if it was unexpired. */
export const redeemNpmConnectionRequest = internalMutation({
  args: { requestHash: v.string() },
  returns: v.union(v.null(), v.id("organizations")),
  handler: async (ctx, { requestHash }) => {
    const maybeRequest = Option.fromNullOr(
      await ctx.db
        .query("connectionRequests")
        .withIndex("by_request_hash", (q) => q.eq("requestHash", requestHash))
        .unique(),
    );
    if (Option.isNone(maybeRequest)) return;
    await ctx.db.delete(maybeRequest.value._id);
    if (maybeRequest.value.expiresAt <= Date.now()) return;
    return maybeRequest.value.organizationId;
  },
});

/**
 * Stores the organization's npm account in `accountKeys`, sealed: a token from that person's npm login. Public, but
 * it acts only with an unexpired request id from `openNpmConnectionRequest`, which it spends. Replaces any npm
 * connection the organization had. Never logs or returns the credential.
 */
export const completeNpmConnection = action({
  args: { requestId: v.string(), token: v.string() },
  returns: v.null(),
  handler: async (ctx, { requestId, token }) => {
    const organizationId = Option.getOrThrowWith(
      Option.fromNullOr(await ctx.runMutation(internal.connections.redeemNpmConnectionRequest, { requestHash: await sha256Hex(requestId) })),
      () => new Error("the connection request is unknown, already used or expired; run connect-npm again"),
    );
    if (token.trim() === "") throw new Error("the npm token is empty");
    await ctx.runAction(components.accountKeys.npmConnection.save, { organizationId, token });
  },
});

const system = v.literal("github");
const refusal = v.object({ status: v.literal("refused"), reason: v.string() });
const refused = (reason: string) => ({ status: "refused" as const, reason });
const connected = v.object({ status: v.literal("connected"), account: v.string(), previousNotEnded: v.optional(v.string()) });

/** What a refused `connect` says to a person who owns no organization a GitHub sign-in could serve. */
const NOTHING_TO_SERVE = "No organization this account owns is bound to a GitHub account, so a sign-in would reach nothing.";

/**
 * Connects the person's account on a system, once, for every organization they own that is bound to a GitHub account,
 * each reaching that GitHub account only. `blob` is the one-time code the system's own sign-in page gave and the verifier
 * it is exchanged with, and nothing else is taken: the component exchanges it, so a token first exists there, sealed.
 * The owner is the account of the live session, and what it serves comes from the records, never from the caller. Logs
 * and answers neither the code nor anything exchanged for it.
 */
export const connect = action({
  args: { sessionToken: v.string(), system, blob: v.string() },
  returns: v.union(connected, refusal),
  handler: async (ctx, { sessionToken, blob }) => {
    // Decided before the code is looked at, so whoever may not connect learns nothing about it.
    const decided = await ctx.runMutation(internal.connections.mayConnect, { sessionToken });
    if (decided.status === "refused") return decided;
    if (!isOneTimeCode(blob)) return refused("Only a system's one-time code can be connected.");
    const answer = await ctx.runAction(components.gitHostGithub.connection.connectShared, {
      owner: decided.owner,
      uses: decided.uses,
      blob,
      requested: [
        { provider: "git-host", resourceType: "organization" },
        { provider: "git-host", resourceType: "repository" },
        { provider: "static-site-host", resourceType: "site" },
      ],
    });
    if (answer.status === "refused") return refused(answer.reason);
    return { status: "connected" as const, account: answer.account.name, ...Struct.pick(answer, ["previousNotEnded"]) };
  },
});

/** An owner adds Jira to the selected organization using a fresh extension authorization. */
export const connectJira = action({
  args: { sessionToken: v.string(), organizationName: v.string(), blob: v.string() },
  returns: v.union(connected, refusal),
  handler: async (ctx, { sessionToken, organizationName, blob }) => {
    const maybeOrganization = Option.fromNullOr(await ctx.runQuery(internal.connections.ownedOrganization, { sessionToken, organizationName }));
    if (Option.isNone(maybeOrganization)) return refused("This organization is unavailable for Jira sign-in.");
    if (!isJiraAuthorization(blob)) return refused("Only Jira's one-time authorization can be connected.");
    // The connector exchanges the code, verifies the read scopes, and binds the credential to one Atlassian site.
    const answer = await ctx.runAction(components.taskBoardJira.connection.connect, {
      organization: maybeOrganization.value,
      reach: ["*"],
      blob,
      requested: [
        { provider: "task-board", resourceType: "board" },
        { provider: "task-board", resourceType: "task" },
      ],
    });
    if (answer.status === "refused") return answer;
    return { status: "connected" as const, account: answer.account.name, ...Struct.pick(answer, ["previousNotEnded"]) };
  },
});

/** A use of the session, so a mutation: it moves the session's end. Writes nothing else. */
export const mayConnect = internalMutation({
  args: { sessionToken: v.string() },
  returns: v.union(
    v.object({
      status: v.literal("allowed"),
      owner: v.id("accounts"),
      uses: v.array(v.object({ organization: v.id("organizations"), reach: v.array(v.string()) })),
    }),
    refusal,
  ),
  handler: async (ctx, { sessionToken }) => {
    const maybeAccount = await accountOf(ctx.db, await extendedSession(ctx.db, sessionToken));
    if (Option.isNone(maybeAccount)) return refused(NOT_SIGNED_IN);
    const owner = maybeAccount.value._id;
    const { uses } = await githubUsesOfAccount(ctx.db, owner);
    if (uses.length === 0) return refused(NOTHING_TO_SERVE);
    return { status: "allowed" as const, owner, uses: uses.map(({ organization, reach }) => ({ organization, reach: [...reach] })) };
  },
});

/** The organizations a GitHub sign-in of the session's account serves. Empty for a dead session, and where it owns none. */
export const connectable = query({
  args: { sessionToken: v.string(), system },
  returns: v.object({ organizations: v.array(v.string()) }),
  handler: async (ctx, { sessionToken }) => {
    const maybeAccount = await signedInAccount(ctx.db, sessionToken);
    if (Option.isNone(maybeAccount)) return { organizations: [] };
    const { owned, uses } = await githubUsesOfAccount(ctx.db, maybeAccount.value._id);
    const served = new Set(uses.map(({ organization }) => organization));
    return {
      organizations: owned
        .filter(({ _id }) => served.has(_id))
        .map(({ name }) => name)
        .sort((left, right) => left.localeCompare(right)),
    };
  },
});

/** Disconnects the selected organization's use of the shared GitHub sign-in. */
export const disconnect = action({
  args: { sessionToken: v.string(), system, organizationName: v.string() },
  returns: v.union(v.object({ status: v.literal("disconnected"), notEnded: v.optional(v.string()) }), v.object({ status: v.literal("missing") }), refusal),
  handler: async (ctx, { sessionToken, organizationName }) => {
    const maybeOrganization = Option.fromNullOr(await ctx.runQuery(internal.connections.ownedOrganization, { sessionToken, organizationName }));
    if (Option.isNone(maybeOrganization)) return { status: "missing" as const };
    const organization = maybeOrganization.value;
    const found = await ctx.runQuery(components.gitHostGithub.connection.ofOrganization, { organization });
    if (found.status !== "connected") return found;
    return await ctx.runAction(components.gitHostGithub.connection.disconnect, { organization, connection: found.connection });
  },
});

export const ownedOrganization = internalQuery({
  args: { sessionToken: v.string(), organizationName: v.string() },
  returns: v.union(v.id("organizations"), v.null()),
  handler: async (ctx, { sessionToken, organizationName }) => {
    const maybeAccount = await signedInAccount(ctx.db, sessionToken);
    if (Option.isNone(maybeAccount)) return;
    const maybeOrganization = await organizationNamed(ctx.db, organizationName);
    if (Option.isNone(maybeOrganization)) return;
    const organizationId = maybeOrganization.value._id;
    if (!(await isOwnerOf(ctx.db, organizationId, maybeAccount.value._id))) return;
    return organizationId;
  },
});

export const start = action({
  args: { ...connectorSignInIdentityArgs, inputs: connectorInputs },
  returns: signInResult,
  handler: startSignIn,
});

export const poll = action({
  args: { ...connectorSignInIdentityArgs, requestId: v.string() },
  returns: signInResult,
  handler: pollSignIn,
});
