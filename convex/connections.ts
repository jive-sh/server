import { v } from "convex/values";
import { components, internal } from "./_generated/api";
import { action, internalAction, internalMutation, internalQuery, query } from "./_generated/server";
import { accountOfSession } from "./model/organizationOwner";
import { membershipOf } from "./model/organizationMembership";
import { NOT_SIGNED_IN, resolveAndExtendSession } from "./model/sessions";
import { githubUsesOfAccount, isJiraAuthorization, isOneTimeCode } from "./model/systemConnections";
import { mintSecret, sha256Hex } from "./model/tokens";

/**
 * An organization's npm connection is held sealed by the `accountKeys` component (`npmConnection`), which
 * `provision` reads it from. No client can read a credential back.
 *
 * Connecting npm is scaffolding until `connections.create` exists (design doc §3), and is what `bun run
 * connect-npm` drives: a deployment admin asks `openNpmConnectionRequest` (through `convex run`, which carries no
 * secret) for a single-use request id, then sends the credential with that id to `completeNpmConnection` in an
 * HTTPS body, so the token never appears on a command line.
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
    const deploymentUrl = process.env.CONVEX_CLOUD_URL;
    if (deploymentUrl === undefined) throw new Error("CONVEX_CLOUD_URL is not set on this deployment");
    const requestId = mintSecret("");
    await ctx.runMutation(internal.connections.storeNpmConnectionRequest, { organizationName, requestHash: await sha256Hex(requestId) });
    return { requestId, deploymentUrl };
  },
});

export const storeNpmConnectionRequest = internalMutation({
  args: { organizationName: v.string(), requestHash: v.string() },
  returns: v.null(),
  handler: async (ctx, { organizationName, requestHash }) => {
    const organization = await ctx.db.query("organizations").withIndex("by_name", (q) => q.eq("name", organizationName)).unique();
    if (organization === null) throw new Error(`no organization is named ${organizationName}`);
    await ctx.db.insert("connectionRequests", { organizationId: organization._id, connector: "npm", requestHash, expiresAt: Date.now() + REQUEST_MS });
    return null;
  },
});

/** Deletes the request whatever its state, and returns its organization if it was unexpired. */
export const redeemNpmConnectionRequest = internalMutation({
  args: { requestHash: v.string() },
  returns: v.union(v.null(), v.id("organizations")),
  handler: async (ctx, { requestHash }) => {
    const request = await ctx.db.query("connectionRequests").withIndex("by_request_hash", (q) => q.eq("requestHash", requestHash)).unique();
    if (request === null) return null;
    await ctx.db.delete(request._id);
    return request.expiresAt > Date.now() ? request.organizationId : null;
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
    const organizationId = await ctx.runMutation(internal.connections.redeemNpmConnectionRequest, { requestHash: await sha256Hex(requestId) });
    if (organizationId === null) throw new Error("the connection request is unknown, already used or expired; run connect-npm again");
    if (token.trim() === "") throw new Error("the npm token is empty");
    await ctx.runAction(components.accountKeys.npmConnection.save, { organizationId, token });
    return null;
  },
});

const system = v.literal("github");
const refused = v.object({ status: v.literal("refused"), reason: v.string() });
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
  returns: v.union(connected, refused),
  handler: async (ctx, { sessionToken, blob }) => {
    // Decided before the code is looked at, so whoever may not connect learns nothing about it.
    const decided = await ctx.runMutation(internal.connections.mayConnect, { sessionToken });
    if (decided.status === "refused") return decided;
    if (!isOneTimeCode(blob)) return { status: "refused" as const, reason: "Only a system's one-time code can be connected." };
    const answer = await ctx.runAction(components.gitHostGithub.connection.connectShared, { owner: decided.owner, uses: decided.uses, blob });
    if (answer.status === "refused") return { status: "refused" as const, reason: answer.reason };
    return {
      status: "connected" as const,
      account: answer.account.name,
      ...(answer.previousNotEnded === undefined ? {} : { previousNotEnded: answer.previousNotEnded }),
    };
  },
});

/** An owner adds Jira to the selected organization using a fresh extension authorization. */
export const connectJira = action({
  args: { sessionToken: v.string(), organizationName: v.string(), blob: v.string() },
  returns: v.union(connected, refused),
  handler: async (ctx, { sessionToken, organizationName, blob }) => {
    const organization = await ctx.runQuery(internal.connections.ownedOrganization, { sessionToken, organizationName });
    if (organization === null) return { status: "refused" as const, reason: "This organization is unavailable for Jira sign-in." };
    if (!isJiraAuthorization(blob)) return { status: "refused" as const, reason: "Only Jira's one-time authorization can be connected." };
    // The connector exchanges the code, verifies the read scopes, and binds the credential to one Atlassian site.
    const answer = await ctx.runAction(components.taskBoardJira.connection.connect, { organization, reach: ["*"], blob });
    if (answer.status === "refused") return answer;
    return {
      status: "connected" as const,
      account: answer.account.name,
      ...(answer.previousNotEnded === undefined ? {} : { previousNotEnded: answer.previousNotEnded }),
    };
  },
});

/** Starts GitHub device authorization for the owner of the organization whose Connect button was used. */
export const startGitHub = action({
  args: { sessionToken: v.string(), organizationName: v.string() },
  returns: v.union(v.object({
    status: v.literal("started"), requestId: v.string(), userCode: v.string(),
    verificationUrl: v.string(), expiresAt: v.number(), pollAfterMs: v.number(),
  }), refused),
  handler: async (ctx, args) => {
    const authorized = await ctx.runQuery(internal.connections.githubSignInAccess, args);
    if (authorized.status === "refused") return authorized;
    if (authorized.organization === undefined) return { status: "refused" as const, reason: NOTHING_TO_SERVE };
    return await ctx.runAction(components.gitHostGithub.deviceSignIn.start, { owner: authorized.owner, organization: authorized.organization });
  },
});

/** The app supplies the request id, and the session determines who may finish or read it. */
export const pollGitHub = action({
  args: { sessionToken: v.string(), requestId: v.string() },
  returns: v.union(
    v.object({ status: v.literal("pending"), pollAfterMs: v.number() }), connected, refused,
    v.object({ status: v.literal("denied"), reason: v.string() }), v.object({ status: v.literal("expired") }),
  ),
  handler: async (ctx, { sessionToken, requestId }) => {
    const authorized = await ctx.runQuery(internal.connections.githubSignInAccess, { sessionToken });
    if (authorized.status === "refused") return authorized;
    return await ctx.runAction(components.gitHostGithub.deviceSignIn.poll, { owner: authorized.owner, uses: authorized.uses, requestId });
  },
});

export const githubSignInAccess = internalQuery({
  args: { sessionToken: v.string(), organizationName: v.optional(v.string()) },
  returns: v.union(v.object({
    status: v.literal("allowed"), owner: v.id("accounts"), organization: v.optional(v.id("organizations")),
    uses: v.array(v.object({ organization: v.id("organizations"), reach: v.array(v.string()) })),
  }), refused),
  handler: async (ctx, { sessionToken, organizationName }) => {
    const account = await accountOfSession(ctx.db, sessionToken);
    if (account === null) return { status: "refused" as const, reason: NOT_SIGNED_IN };
    const { owned, uses } = await githubUsesOfAccount(ctx.db, account._id);
    const selected = owned.find(({ name }) => name === organizationName);
    if (organizationName !== undefined && !uses.some(({ organization }) => organization === selected?._id)) {
      return { status: "refused" as const, reason: "This organization is unavailable for GitHub sign-in." };
    }
    if (uses.length === 0) return { status: "refused" as const, reason: NOTHING_TO_SERVE };
    return {
      status: "allowed" as const, owner: account._id, ...(selected === undefined ? {} : { organization: selected._id }),
      uses: uses.map(({ organization, reach }) => ({ organization, reach: [...reach] })),
    };
  },
});

/** A use of the session, so a mutation: it moves the session's end. Writes nothing else. */
export const mayConnect = internalMutation({
  args: { sessionToken: v.string() },
  returns: v.union(
    v.object({ status: v.literal("allowed"), owner: v.id("accounts"), uses: v.array(v.object({ organization: v.id("organizations"), reach: v.array(v.string()) })) }),
    v.object({ status: v.literal("refused"), reason: v.string() }),
  ),
  handler: async (ctx, { sessionToken }) => {
    const session = await resolveAndExtendSession(ctx.db, sessionToken);
    const account = session === null ? null : await ctx.db.get(session.accountId);
    if (account === null) return { status: "refused" as const, reason: NOT_SIGNED_IN };
    const { uses } = await githubUsesOfAccount(ctx.db, account._id);
    if (uses.length === 0) return { status: "refused" as const, reason: NOTHING_TO_SERVE };
    return { status: "allowed" as const, owner: account._id, uses: uses.map(({ organization, reach }) => ({ organization, reach: [...reach] })) };
  },
});

/** The organizations a GitHub sign-in of the session's account serves. Empty for a dead session, and where it owns none. */
export const connectable = query({
  args: { sessionToken: v.string(), system },
  returns: v.object({ organizations: v.array(v.string()) }),
  handler: async (ctx, { sessionToken }) => {
    const account = await accountOfSession(ctx.db, sessionToken);
    if (account === null) return { organizations: [] };
    const { owned, uses } = await githubUsesOfAccount(ctx.db, account._id);
    const served = new Set(uses.map(({ organization }) => organization));
    return { organizations: owned.filter(({ _id }) => served.has(_id)).map(({ name }) => name).sort((left, right) => left.localeCompare(right)) };
  },
});

/** Disconnects the selected organization's use of the shared GitHub sign-in. */
export const disconnect = action({
  args: { sessionToken: v.string(), system, organizationName: v.string() },
  returns: v.union(
    v.object({ status: v.literal("disconnected"), notEnded: v.optional(v.string()) }),
    v.object({ status: v.literal("missing") }),
    v.object({ status: v.literal("refused"), reason: v.string() }),
  ),
  handler: async (ctx, { sessionToken, organizationName }) => {
    const organization = await ctx.runQuery(internal.connections.ownedOrganization, { sessionToken, organizationName });
    if (organization === null) return { status: "missing" as const };
    const found = await ctx.runQuery(components.gitHostGithub.connection.ofOrganization, { organization });
    if (found.status !== "connected") return found;
    return await ctx.runAction(components.gitHostGithub.connection.disconnect, { organization, connection: found.connection });
  },
});

export const ownedOrganization = internalQuery({
  args: { sessionToken: v.string(), organizationName: v.string() },
  returns: v.union(v.id("organizations"), v.null()),
  handler: async (ctx, { sessionToken, organizationName }) => {
    const account = await accountOfSession(ctx.db, sessionToken);
    if (account === null) return null;
    const found = await ctx.db.query("organizations").withIndex("by_name", (q) => q.eq("name", organizationName)).unique();
    if (found === null) return null;
    const membership = await membershipOf(ctx.db, found._id, account._id);
    return membership?.role === "owner" ? found._id : null;
  },
});
