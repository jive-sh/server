import { v } from "convex/values";
import { open, seal } from "jive-abstract-connector";
import { components, internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { internalAction, internalMutation, internalQuery, type ActionCtx } from "./_generated/server";
import { managedOAuthTarget, OAUTH_REQUEST_MS, oauthAuthorization } from "./model/connectorOAuth";
import { connectorInputs, expired, type SignInResult, unavailable, validConnectorInputs } from "./model/connectorSignInContract";
import { driverFor, showDevice } from "./model/connectorSignInDrivers";
import { membershipOf } from "./model/organizationMembership";
import { NOT_SIGNED_IN, resolveSession } from "./model/sessions";
import { githubUsesOfAccount } from "./model/systemConnections";
import { mintSecret, sha256Hex } from "./model/tokens";

export const connectorSignInIdentityArgs = { sessionToken: v.string(), organizationName: v.string(), system: v.string() };
const refused = (reason: string) => ({ status: "refused", reason }) as const;
const completed = (mount: string, connection: string): SignInResult => ({
  status: "completed", step: { kind: "done", connectionId: mount + ":" + connection },
});
const verifierBinding = (requestId: string) => "connector-oauth:" + requestId;

const authorizationBinding = (requestId: string) => "connector-oauth-url:" + requestId;
type OAuthPresentation = Pick<Doc<"connectorOAuthRequests">, "requestId" | "authorization" | "expiresAt">;

function oauthPresentation({ requestId, authorization, expiresAt }: OAuthPresentation) {
  return { status: "waiting" as const, requestId, authorization, expiresAt };
}

async function showOAuth({ requestId, authorization, expiresAt }: OAuthPresentation): Promise<SignInResult> {
  const opened = await open(process.env.CONNECTION_KEY, authorization, authorizationBinding(requestId));
  if (typeof opened === "string") return unavailable;
  return { status: "waiting", requestId,
    step: { kind: "oauth-pkce", authorizationUrl: opened.plaintext, expiresAt, pollAfterMs: 2000 } };
}

function stillLive(session: Doc<"sessions"> | null, owner: Id<"accounts">): boolean {
  return session !== null && session.accountId === owner && session.revokedAt === undefined && session.expiresAt > Date.now();
}

export const access = internalQuery({
  args: { ...connectorSignInIdentityArgs, sharedGitHub: v.boolean(), requiresManagedTarget: v.optional(v.boolean()) },
  handler: async (ctx, { sessionToken, organizationName, system, sharedGitHub, requiresManagedTarget }) => {
    const session = await resolveSession(ctx.db, sessionToken);
    if (session === null) return refused(NOT_SIGNED_IN);
    const owner = session.accountId;
    if (await ctx.db.get(owner) === null) return refused(NOT_SIGNED_IN);
    const organization = await ctx.db.query("organizations").withIndex("by_name", (q) => q.eq("name", organizationName)).unique();
    if (organization === null || (await membershipOf(ctx.db, organization._id, owner))?.role !== "owner") return unavailable;
    if (system === "npm") {
      const { hasToken } = await ctx.runQuery(components.accountKeys.npmConnection.status, { organizationId: organization._id });
      if (hasToken) return refused("This organization already has an npm connection.");
    }
    if (requiresManagedTarget && organization.convexServer?.hosting !== "managed") return unavailable;
    const managedTarget = requiresManagedTarget && organization.convexServer !== undefined
      ? { name: organization.name, url: organization.convexServer.url } : undefined;
    const uses = sharedGitHub ? (await githubUsesOfAccount(ctx.db, owner)).uses : [{ organization: organization._id, reach: ["*"] }];
    if (!uses.some((use) => use.organization === organization._id)) return unavailable;
    return { status: "allowed" as const, owner, organization: organization._id, session: session._id,
      uses: uses.map(({ organization, reach }) => ({ organization, reach: [...reach] })),
      ...(managedTarget === undefined ? {} : { managedTarget }) };
  },
});

type SignInIdentity = { sessionToken: string; organizationName: string; system: string };
export async function startSignIn(ctx: ActionCtx, { inputs, ...identity }: SignInIdentity & { inputs: Record<string, string> }): Promise<SignInResult> {
  const installed = driverFor(identity.system);
  if (installed === null) return unavailable;
  const { driver } = installed;
  const auth = await ctx.runQuery(internal.connectorSignIns.access, { ...identity, sharedGitHub: driver.kind === "device-code" && driver.sharedGitHub === true,
    ...(driver.kind === "oauth-pkce" && driver.requiresManagedTarget ? { requiresManagedTarget: true } : {}),
  });
  if (auth.status === "refused") return auth;
  if (!validConnectorInputs(driver.declaration, inputs)) return refused("Enter the requested connector inputs.");
  if (driver.kind === "device-code") {
    const result = await ctx.runAction(driver.start, { owner: auth.owner, organization: auth.organization,
      requested: driver.requested.map(({ provider, resourceType }) => ({ provider, resourceType })),
      ...(Object.keys(inputs).length === 0 ? {} : { inputs }),
    });
    return result.status === "refused" ? result : showDevice(result);
  }
  const siteUrl = process.env.CONVEX_SITE_URL;
  if (siteUrl === undefined) return unavailable;
  const requestId = mintSecret("");
  const state = mintSecret("");
  const verifier = mintSecret("");
  const protectedVerifier = await seal(process.env.CONNECTION_KEY, verifier, verifierBinding(requestId));
  if (typeof protectedVerifier === "string") return unavailable;
  const endpoint = await oauthAuthorization({ driver, siteUrl, state, verifier }).catch(() => null);
  if (endpoint === null) return unavailable;
  const authorization = await seal(process.env.CONNECTION_KEY, endpoint.authorizationUrl, authorizationBinding(requestId));
  if (typeof authorization === "string") return unavailable;
  const issued = await ctx.runMutation(internal.connectorSignIns.storeOAuth, {
    owner: auth.owner, session: auth.session, organization: auth.organization, system: identity.system, inputs, requestId,
    stateHash: await sha256Hex(state), expiresAt: Date.now() + OAUTH_REQUEST_MS,
    authorization, redirectUri: endpoint.redirectUri, verifier: protectedVerifier,
    ...(auth.managedTarget === undefined ? {} : { managedTarget: auth.managedTarget }),
  });
  return issued.status === "waiting" ? showOAuth(issued) : issued;
}

export async function pollSignIn(ctx: ActionCtx, { requestId, ...identity }: SignInIdentity & { requestId: string }): Promise<SignInResult> {
  const installed = driverFor(identity.system);
  if (installed === null) return unavailable;
  const { mount, driver } = installed;
  const auth = await ctx.runQuery(internal.connectorSignIns.access, { ...identity, sharedGitHub: driver.kind === "device-code" && driver.sharedGitHub === true,
    ...(driver.kind === "oauth-pkce" && driver.requiresManagedTarget ? { requiresManagedTarget: true } : {}),
  });
  if (auth.status === "refused") return auth;
  if (driver.kind === "oauth-pkce") {
    const response = await ctx.runQuery(internal.connectorSignIns.readOAuth, {
      requestId, owner: auth.owner, session: auth.session, organization: auth.organization, system: identity.system,
    });
    return response.status === "waiting" ? showOAuth(response) : response;
  }
  const result = await ctx.runAction(driver.poll, {
    owner: auth.owner, requestId, organization: auth.organization, uses: auth.uses,
  });
  switch (result.status) {
    case "pending": {
      const instructions = await ctx.runQuery(driver.present, { owner: auth.owner, organization: auth.organization, requestId });
      return instructions?.status === "started" && instructions.requestId === requestId
        ? showDevice(instructions, result.pollAfterMs) : expired;
    }
    case "connected": return result.connectionId === undefined ? unavailable : completed(mount, result.connectionId);
    case "expired": return expired;
    case "denied": return refused(result.reason);
    case "refused": return result;
  }
}


const oauthIntent = { owner: v.id("accounts"), session: v.id("sessions"), organization: v.id("organizations"), system: v.string() };
export const storeOAuth = internalMutation({
  args: {
    ...oauthIntent, requestId: v.string(), stateHash: v.string(), expiresAt: v.number(),
    authorization: v.object({ sealed: v.string(), keyVersion: v.number() }), redirectUri: v.string(), inputs: connectorInputs,
    managedTarget: v.optional(managedOAuthTarget),
    verifier: v.object({ sealed: v.string(), keyVersion: v.number() }),
  },
  handler: async (ctx, { verifier, ...row }) => {
    if (!stillLive(await ctx.db.get(row.session), row.owner) || (await membershipOf(ctx.db, row.organization, row.owner))?.role !== "owner") return unavailable;
    const existing = await ctx.db.query("connectorOAuthRequests").withIndex("by_intent", (q) =>
      q.eq("owner", row.owner).eq("organization", row.organization).eq("system", row.system)).unique();
    if (existing !== null && existing.expiresAt > Date.now() && (existing.state.status === "waiting" || existing.state.status === "exchanging")) {
      return existing.session === row.session ? oauthPresentation(existing) : unavailable;
    }
    const request = { ...row, state: { status: "waiting" as const, verifier } };
    if (existing === null) await ctx.db.insert("connectorOAuthRequests", request);
    else await ctx.db.replace(existing._id, request);
    return oauthPresentation(row);
  },
});

export const readOAuth = internalQuery({
  args: { ...oauthIntent, requestId: v.string() },
  handler: async (ctx, args) => {
    const row = await ctx.db.query("connectorOAuthRequests").withIndex("by_request", (q) => q.eq("requestId", args.requestId)).unique();
    if (row === null || row.owner !== args.owner || row.session !== args.session || row.organization !== args.organization || row.system !== args.system) return unavailable;
    if (row.expiresAt <= Date.now()) return expired;
    if (row.state.status === "completed") return { status: "completed" as const, step: { kind: "done" as const, connectionId: row.state.connectionId } };
    return row.state.status === "refused" ? row.state : oauthPresentation(row);
  },
});

export const claimOAuth = internalMutation({
  args: { stateHash: v.string() },
  handler: async (ctx, { stateHash }) => {
    const row = await ctx.db.query("connectorOAuthRequests").withIndex("by_state", (q) => q.eq("stateHash", stateHash)).unique();
    if (row === null || row.state.status !== "waiting" || row.expiresAt <= Date.now()) return null;
    if (!stillLive(await ctx.db.get(row.session), row.owner) || (await membershipOf(ctx.db, row.organization, row.owner))?.role !== "owner") return null;
    if (row.managedTarget !== undefined) {
      const current = await ctx.db.get(row.organization);
      if (current?.name !== row.managedTarget.name || current.convexServer?.hosting !== "managed"
        || current.convexServer.url !== row.managedTarget.url) return null;
    }
    await ctx.db.patch(row._id, { state: { status: "exchanging" } });
    return { id: row._id, requestId: row.requestId, system: row.system, organization: row.organization,
      verifier: row.state.verifier, redirectUri: row.redirectUri, inputs: row.inputs,
      ...(row.managedTarget === undefined ? {} : { managedTarget: row.managedTarget }) };
  },
});

export const finishOAuth = internalMutation({
  args: { id: v.id("connectorOAuthRequests"), requestId: v.string(), outcome: v.union(
    v.object({ status: v.literal("completed"), connectionId: v.string() }),
    v.object({ status: v.literal("refused"), reason: v.string() }),
  ) },
  returns: v.null(),
  handler: async (ctx, { id, requestId, outcome }) => {
    const row = await ctx.db.get(id);
    if (row?.requestId === requestId && row.state.status === "exchanging") await ctx.db.patch(id, { state: outcome });
    return null;
  },
});

export const receiveOAuth = internalAction({
  args: { state: v.string(), code: v.optional(v.string()) },
  returns: v.boolean(),
  handler: async (ctx, { state, code }) => {
    const request = await ctx.runMutation(internal.connectorSignIns.claimOAuth, { stateHash: await sha256Hex(state) });
    if (request === null) return false;
    const installed = driverFor(request.system);
    let outcome: { status: "completed"; connectionId: string } | typeof unavailable = unavailable;
    const verifier = await open(process.env.CONNECTION_KEY, request.verifier, verifierBinding(request.requestId));
    if (code === undefined) outcome = refused("Authorization was declined.");
    else if (installed?.driver.kind === "oauth-pkce" && typeof verifier !== "string") {
      const target = request.managedTarget;
      const context = target === undefined ? {} : { serverName: target.name, serverUrl: target.url, ownProject: "jive-server" };
      const answer = await ctx.runAction(installed.driver.connect, {
        organization: request.organization, reach: target === undefined ? ["*"] : [target.name],
        requested: installed.driver.requested.map(({ provider, resourceType }) => ({ provider, resourceType })),
        blob: JSON.stringify({ code, verifier: verifier.plaintext, redirectUri: request.redirectUri, inputs: request.inputs, ...context }),
      }).catch(() => null);
      if (answer?.status === "connected") outcome = { status: "completed", connectionId: installed.mount + ":" + answer.connection };
    }
    await ctx.runMutation(internal.connectorSignIns.finishOAuth, { id: request.id, requestId: request.requestId, outcome });
    return outcome.status === "completed";
  },
});
