import { makeFunctionReference } from "convex/server";
import { v, type Infer, type ObjectType } from "convex/values";
import { Option } from "effect";
import { open, seal, type SealedCredential } from "jive-abstract-connector";
import { components, internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { internalAction, internalMutation, internalQuery, type ActionCtx, type DatabaseReader } from "./_generated/server";
import { managedServerOf } from "./model/convexServers";
import { managedOAuthTarget, OAUTH_REQUEST_MS, oauthAuthorization } from "./model/connectorOAuth";
import {
  connectorInputs,
  expired,
  signInRefusal,
  type SignInRefusal,
  type SignInResult,
  unavailable,
  validConnectorInputs,
} from "./model/connectorSignInContract";
import { installedDriver, showDevice, type ConnectorDriver, type OAuthDriver } from "./model/connectorSignInDrivers";
import { optionalField } from "./model/optionalField";
import { isOwnerOf, organizationNamed } from "./model/organizationMembership";
import { accountOf, isLive, liveSession, NOT_SIGNED_IN } from "./model/sessions";
import { githubUsesOfAccount } from "./model/systemConnections";
import { mintSecret, sha256Hex } from "./model/tokens";

export const connectorSignInIdentityArgs = { sessionToken: v.string(), organizationName: v.string(), system: v.string() };
const refused = (reason: string) => ({ status: "refused", reason }) as const;
const completed = (mount: string, connection: string): SignInResult => ({
  status: "completed",
  step: { kind: "done", connectionId: mount + ":" + connection },
});
const verifierBinding = (requestId: string) => "connector-oauth:" + requestId;
const authorizationBinding = (requestId: string) => "connector-oauth-url:" + requestId;

/** This deployment's `CONNECTION_KEY`, which the connector abstract seals under; none while it is unset, when nothing seals or opens. */
const connectionKey = () => Option.fromUndefinedOr(process.env["CONNECTION_KEY"]);

/** Seals text bound to one request; none when this deployment has no key that can. */
async function sealFor(binding: string, plaintext: string): Promise<Option.Option<SealedCredential>> {
  const maybeKey = connectionKey();
  if (Option.isNone(maybeKey)) return Option.none();
  const sealed = await seal(maybeKey.value, plaintext, binding);
  return typeof sealed === "string" ? Option.none() : Option.some(sealed);
}

/** Opens what `sealFor` sealed for the same request; none when this deployment's key can't. */
async function openFor(binding: string, sealed: SealedCredential): Promise<Option.Option<string>> {
  const maybeKey = connectionKey();
  if (Option.isNone(maybeKey)) return Option.none();
  const opened = await open(maybeKey.value, sealed, binding);
  return typeof opened === "string" ? Option.none() : Option.some(opened.plaintext);
}

/*
 * What `access`, `storeOAuth`, `readOAuth` and `claimOAuth` answer. They declare no `returns`, so the generated `internal`
 * types each answer as any, and their callers here name them with these types instead.
 */
const sealedText = v.object({ sealed: v.string(), keyVersion: v.number() });
type StoredRequest = Doc<"connectorOAuthRequests">;
type OAuthWaiting = Pick<StoredRequest, "requestId" | "authorization" | "expiresAt"> & { readonly status: "waiting" };
type OAuthAnswer = OAuthWaiting | Extract<SignInResult, { status: "completed" }> | SignInRefusal;
type AllowedAccess = Pick<StoredRequest, "owner" | "organization" | "session" | "managedTarget"> & {
  readonly status: "allowed";
  readonly uses: Array<{ organization: Id<"organizations">; reach: string[] }>;
};
type AccessAnswer = AllowedAccess | SignInRefusal;
/** `claimOAuth` answers null in its place when there is nothing to claim. */
type ClaimedRequest = Pick<StoredRequest, "requestId" | "system" | "organization" | "redirectUri" | "inputs" | "managedTarget"> & {
  readonly id: Id<"connectorOAuthRequests">;
  readonly verifier: Infer<typeof sealedText>;
};

const accessArgs = { ...connectorSignInIdentityArgs, sharedGitHub: v.boolean(), requiresManagedTarget: v.optional(v.boolean()) };
const oauthIntent = { owner: v.id("accounts"), session: v.id("sessions"), organization: v.id("organizations"), system: v.string() };
const storeOAuthArgs = {
  ...oauthIntent,
  requestId: v.string(),
  stateHash: v.string(),
  expiresAt: v.number(),
  authorization: sealedText,
  redirectUri: v.string(),
  inputs: connectorInputs,
  managedTarget: v.optional(managedOAuthTarget),
  verifier: sealedText,
};
const readOAuthArgs = { ...oauthIntent, requestId: v.string() };
const claimOAuthArgs = { stateHash: v.string() };

const askAccess = makeFunctionReference<"query", ObjectType<typeof accessArgs>, AccessAnswer>("connectorSignIns:access");
const askStoreOAuth = makeFunctionReference<"mutation", ObjectType<typeof storeOAuthArgs>, OAuthAnswer>("connectorSignIns:storeOAuth");
const askReadOAuth = makeFunctionReference<"query", ObjectType<typeof readOAuthArgs>, OAuthAnswer>("connectorSignIns:readOAuth");
const askClaimOAuth = makeFunctionReference<"mutation", ObjectType<typeof claimOAuthArgs>, ClaimedRequest>("connectorSignIns:claimOAuth");

const oauthPresentation = ({ requestId, authorization, expiresAt }: Pick<StoredRequest, "requestId" | "authorization" | "expiresAt">): OAuthWaiting => ({
  status: "waiting",
  requestId,
  authorization,
  expiresAt,
});

const showOAuth = async ({ requestId, authorization, expiresAt }: OAuthWaiting): Promise<SignInResult> =>
  Option.match(await openFor(authorizationBinding(requestId), authorization), {
    onNone: () => unavailable,
    onSome: (authorizationUrl) => ({ status: "waiting", requestId, step: { kind: "oauth-pkce", authorizationUrl, expiresAt, pollAfterMs: 2000 } }),
  });

/** Whether the session that started a request is still its owner's and live, and they still own the organization. */
async function mayStillConnect(
  db: DatabaseReader,
  row: { readonly session: Id<"sessions">; readonly owner: Id<"accounts">; readonly organization: Id<"organizations"> },
): Promise<boolean> {
  const maybeSession = Option.fromNullOr(await db.get(row.session));
  return Option.exists(maybeSession, (session) => session.accountId === row.owner && isLive(session)) && (await isOwnerOf(db, row.organization, row.owner));
}

export const access = internalQuery({
  args: accessArgs,
  handler: async (ctx, { sessionToken, organizationName, system, sharedGitHub, ...asked }): Promise<AccessAnswer> => {
    const maybeSession = await liveSession(ctx.db, sessionToken);
    if (Option.isNone(maybeSession) || Option.isNone(await accountOf(ctx.db, maybeSession))) return refused(NOT_SIGNED_IN);
    const session = maybeSession.value;
    const owner = session.accountId;
    const maybeOrganization = await organizationNamed(ctx.db, organizationName);
    if (Option.isNone(maybeOrganization)) return unavailable;
    const organization = maybeOrganization.value;
    if (!(await isOwnerOf(ctx.db, organization._id, owner))) return unavailable;
    if (system === "npm") {
      const { hasToken } = await ctx.runQuery(components.accountKeys.npmConnection.status, { organizationId: organization._id });
      if (hasToken) return refused("This organization already has an npm connection.");
    }
    const requiresManagedTarget = Option.contains(Option.fromUndefinedOr(asked.requiresManagedTarget), true);
    const maybeServer = requiresManagedTarget ? managedServerOf(Option.fromUndefinedOr(organization.convexServer)) : Option.none();
    if (requiresManagedTarget && Option.isNone(maybeServer)) return unavailable;
    const uses = sharedGitHub ? (await githubUsesOfAccount(ctx.db, owner)).uses : [{ organization: organization._id, reach: ["*"] }];
    if (!uses.some((use) => use.organization === organization._id)) return unavailable;
    return {
      status: "allowed",
      owner,
      organization: organization._id,
      session: session._id,
      uses: uses.map(({ organization, reach }) => ({ organization, reach: [...reach] })),
      ...optionalField(
        "managedTarget",
        Option.map(maybeServer, ({ url }) => ({ name: organization.name, url })),
      ),
    };
  },
});

type SignInIdentity = { sessionToken: string; organizationName: string; system: string };

/** Whether the caller may sign the organization in with this driver, and for what. */
const accessFor = (ctx: ActionCtx, identity: SignInIdentity, driver: ConnectorDriver): Promise<AccessAnswer> =>
  ctx.runQuery(askAccess, {
    ...identity,
    sharedGitHub: driver.kind === "device-code" && driver.sharedGitHub,
    ...(driver.kind === "oauth-pkce" && driver.requiresManagedTarget ? { requiresManagedTarget: true } : {}),
  });

const requestedOf = ({ requested }: ConnectorDriver) => requested.map(({ provider, resourceType }) => ({ provider, resourceType }));

/** Stores a request for the provider's consent page, and shows its address. */
async function startOAuth(
  ctx: ActionCtx,
  input: {
    readonly driver: OAuthDriver;
    readonly auth: AllowedAccess;
    readonly system: string;
    readonly inputs: Record<string, string>;
  },
): Promise<SignInResult> {
  const { driver, auth, system, inputs } = input;
  const maybeSite = Option.fromUndefinedOr(process.env["CONVEX_SITE_URL"]);
  if (Option.isNone(maybeSite)) return unavailable;
  const requestId = mintSecret("");
  const state = mintSecret("");
  const verifier = mintSecret("");
  const maybeVerifier = await sealFor(verifierBinding(requestId), verifier);
  if (Option.isNone(maybeVerifier)) return unavailable;
  const endpoint = await oauthAuthorization({ driver, siteUrl: maybeSite.value, state, verifier }).then(
    (addresses) => ({ status: "ready" as const, ...addresses }),
    () => unavailable,
  );
  if (endpoint.status === "refused") return endpoint;
  const maybeAuthorization = await sealFor(authorizationBinding(requestId), endpoint.authorizationUrl);
  if (Option.isNone(maybeAuthorization)) return unavailable;
  const issued = await ctx.runMutation(askStoreOAuth, {
    owner: auth.owner,
    session: auth.session,
    organization: auth.organization,
    system,
    inputs,
    requestId,
    stateHash: await sha256Hex(state),
    expiresAt: Date.now() + OAUTH_REQUEST_MS,
    authorization: maybeAuthorization.value,
    redirectUri: endpoint.redirectUri,
    verifier: maybeVerifier.value,
    ...optionalField("managedTarget", Option.fromUndefinedOr(auth.managedTarget)),
  });
  return issued.status === "waiting" ? showOAuth(issued) : issued;
}

export async function startSignIn(ctx: ActionCtx, { inputs, ...identity }: SignInIdentity & { inputs: Record<string, string> }): Promise<SignInResult> {
  const maybeInstalled = installedDriver(identity.system);
  if (Option.isNone(maybeInstalled)) return unavailable;
  const { driver } = maybeInstalled.value;
  const auth = await accessFor(ctx, identity, driver);
  if (auth.status === "refused") return auth;
  if (!validConnectorInputs(driver.declaration, inputs)) return refused("Enter the requested connector inputs.");
  if (driver.kind === "oauth-pkce") return await startOAuth(ctx, { driver, auth, system: identity.system, inputs });
  const result = await ctx.runAction(driver.start, {
    owner: auth.owner,
    organization: auth.organization,
    requested: requestedOf(driver),
    ...(Object.keys(inputs).length === 0 ? {} : { inputs }),
  });
  return result.status === "refused" ? result : showDevice(result);
}

export async function pollSignIn(ctx: ActionCtx, { requestId, ...identity }: SignInIdentity & { requestId: string }): Promise<SignInResult> {
  const maybeInstalled = installedDriver(identity.system);
  if (Option.isNone(maybeInstalled)) return unavailable;
  const { mount, driver } = maybeInstalled.value;
  const auth = await accessFor(ctx, identity, driver);
  if (auth.status === "refused") return auth;
  if (driver.kind === "oauth-pkce") {
    const response = await ctx.runQuery(askReadOAuth, {
      requestId,
      owner: auth.owner,
      session: auth.session,
      organization: auth.organization,
      system: identity.system,
    });
    return response.status === "waiting" ? showOAuth(response) : response;
  }
  const result = await ctx.runAction(driver.poll, {
    owner: auth.owner,
    requestId,
    organization: auth.organization,
    uses: auth.uses,
  });
  switch (result.status) {
    case "pending": {
      const maybeInstructions = Option.fromNullOr(await ctx.runQuery(driver.present, { owner: auth.owner, organization: auth.organization, requestId }));
      return Option.match(
        Option.filter(maybeInstructions, (instructions) => instructions.requestId === requestId),
        {
          onNone: () => expired,
          onSome: (instructions) => showDevice(instructions, result.pollAfterMs),
        },
      );
    }
    case "connected":
      return Option.match(Option.fromUndefinedOr(result.connectionId), { onNone: () => unavailable, onSome: (connectionId) => completed(mount, connectionId) });
    case "expired":
      return expired;
    case "denied":
      return refused(result.reason);
    case "refused":
      return result;
  }
}

export const storeOAuth = internalMutation({
  args: storeOAuthArgs,
  handler: async (ctx, { verifier, ...row }): Promise<OAuthAnswer> => {
    if (!(await mayStillConnect(ctx.db, row))) return unavailable;
    const maybeExisting = Option.fromNullOr(
      await ctx.db
        .query("connectorOAuthRequests")
        .withIndex("by_intent", (q) => q.eq("owner", row.owner).eq("organization", row.organization).eq("system", row.system))
        .unique(),
    );
    const maybeOpen = Option.filter(
      maybeExisting,
      ({ expiresAt, state }) => expiresAt > Date.now() && (state.status === "waiting" || state.status === "exchanging"),
    );
    if (Option.isSome(maybeOpen)) return maybeOpen.value.session === row.session ? oauthPresentation(maybeOpen.value) : unavailable;
    const request = { ...row, state: { status: "waiting" as const, verifier } };
    if (Option.isNone(maybeExisting)) await ctx.db.insert("connectorOAuthRequests", request);
    else await ctx.db.replace(maybeExisting.value._id, request);
    return oauthPresentation(row);
  },
});

export const readOAuth = internalQuery({
  args: readOAuthArgs,
  handler: async (ctx, args): Promise<OAuthAnswer> => {
    const maybeRow = Option.filter(
      Option.fromNullOr(
        await ctx.db
          .query("connectorOAuthRequests")
          .withIndex("by_request", (q) => q.eq("requestId", args.requestId))
          .unique(),
      ),
      (row) => row.owner === args.owner && row.session === args.session && row.organization === args.organization && row.system === args.system,
    );
    if (Option.isNone(maybeRow)) return unavailable;
    const row = maybeRow.value;
    if (row.expiresAt <= Date.now()) return expired;
    if (row.state.status === "completed") return { status: "completed", step: { kind: "done", connectionId: row.state.connectionId } };
    return row.state.status === "refused" ? row.state : oauthPresentation(row);
  },
});

/** Whether the organization is still the one, at the address, a request was started for. */
async function isStillTarget(db: DatabaseReader, organizationId: Id<"organizations">, target: Infer<typeof managedOAuthTarget>): Promise<boolean> {
  const maybeOrganization = Option.filter(Option.fromNullOr(await db.get(organizationId)), ({ name }) => name === target.name);
  const maybeServer = managedServerOf(Option.flatMapNullishOr(maybeOrganization, (organization) => organization.convexServer));
  return Option.exists(maybeServer, ({ url }) => url === target.url);
}

/** Claims a waiting request by its state, once, or null: it is unknown, used or expired, or its owner or target changed since. */
export const claimOAuth = internalMutation({
  args: claimOAuthArgs,
  handler: async (ctx, { stateHash }) => {
    const maybeRow = Option.filter(
      Option.fromNullOr(
        await ctx.db
          .query("connectorOAuthRequests")
          .withIndex("by_state", (q) => q.eq("stateHash", stateHash))
          .unique(),
      ),
      ({ expiresAt }) => expiresAt > Date.now(),
    );
    if (Option.isNone(maybeRow)) return;
    const row = maybeRow.value;
    if (row.state.status !== "waiting" || !(await mayStillConnect(ctx.db, row))) return;
    const maybeTarget = Option.fromUndefinedOr(row.managedTarget);
    if (Option.isSome(maybeTarget) && !(await isStillTarget(ctx.db, row.organization, maybeTarget.value))) return;
    await ctx.db.patch(row._id, { state: { status: "exchanging" } });
    const claimed: ClaimedRequest = {
      id: row._id,
      requestId: row.requestId,
      system: row.system,
      organization: row.organization,
      verifier: row.state.verifier,
      redirectUri: row.redirectUri,
      inputs: row.inputs,
      ...optionalField("managedTarget", maybeTarget),
    };
    return claimed;
  },
});

const oauthOutcome = v.union(v.object({ status: v.literal("completed"), connectionId: v.string() }), signInRefusal);
type OAuthOutcome = Infer<typeof oauthOutcome>;

export const finishOAuth = internalMutation({
  args: { id: v.id("connectorOAuthRequests"), requestId: v.string(), outcome: oauthOutcome },
  returns: v.null(),
  handler: async (ctx, { id, requestId, outcome }) => {
    const maybeExchanging = Option.filter(Option.fromNullOr(await ctx.db.get(id)), (row) => row.requestId === requestId && row.state.status === "exchanging");
    if (Option.isSome(maybeExchanging)) await ctx.db.patch(id, { state: outcome });
  },
});

/** Exchanges the code a provider sent for the connection the request was for. */
async function exchangeCode(ctx: ActionCtx, request: ClaimedRequest, code: string): Promise<OAuthOutcome> {
  const maybeInstalled = installedDriver(request.system);
  const maybeVerifier = await openFor(verifierBinding(request.requestId), request.verifier);
  if (Option.isNone(maybeInstalled) || Option.isNone(maybeVerifier)) return unavailable;
  const { mount, driver } = maybeInstalled.value;
  if (driver.kind !== "oauth-pkce") return unavailable;
  const maybeTarget = Option.fromUndefinedOr(request.managedTarget);
  const context = Option.match(maybeTarget, {
    onNone: () => ({}),
    onSome: ({ name, url }) => ({ serverName: name, serverUrl: url, ownProject: "jive-server" }),
  });
  return await ctx
    .runAction(driver.connect, {
      organization: request.organization,
      reach: Option.match(maybeTarget, { onNone: () => ["*"], onSome: ({ name }) => [name] }),
      requested: requestedOf(driver),
      blob: JSON.stringify({ code, verifier: maybeVerifier.value, redirectUri: request.redirectUri, inputs: request.inputs, ...context }),
    })
    .then(
      (answer) => (answer.status === "connected" ? { status: "completed" as const, connectionId: mount + ":" + answer.connection } : unavailable),
      () => unavailable,
    );
}

export const receiveOAuth = internalAction({
  args: { state: v.string(), code: v.optional(v.string()) },
  returns: v.boolean(),
  handler: async (ctx, { state, ...answer }) => {
    const maybeRequest = Option.fromNullOr(await ctx.runMutation(askClaimOAuth, { stateHash: await sha256Hex(state) }));
    if (Option.isNone(maybeRequest)) return false;
    const request = maybeRequest.value;
    const maybeCode = Option.fromUndefinedOr(answer.code);
    const outcome = Option.isNone(maybeCode) ? refused("Authorization was declined.") : await exchangeCode(ctx, request, maybeCode.value);
    await ctx.runMutation(internal.connectorSignIns.finishOAuth, { id: request.id, requestId: request.requestId, outcome });
    return outcome.status === "completed";
  },
});
