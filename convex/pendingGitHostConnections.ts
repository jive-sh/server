import { ConvexError, v, type Infer } from "convex/values";
import { Option, Schema } from "effect";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { action, internalMutation, internalQuery, mutation, query } from "./_generated/server";
import {
  connectDeclaration,
  connectorInputs,
  expired,
  signInResult,
  unavailable,
  validConnectorInputs,
  type SignInResult,
} from "./model/connectorSignInContract";
import {
  accessTokenOfBlob,
  gitHostConnectorFor,
  gitHostConnectorOptions,
  listGitHubRepositories,
  openPendingCredential,
  openPendingDeviceCode,
  PENDING_CONNECTION_TTL_MS,
  pendingRepository,
  pollGitHubDeviceSignIn,
  sealPendingCredential,
  sealPendingDeviceCode,
  startGitHubDeviceSignIn,
} from "./model/gitHostConnectors";
import { optionalField } from "./model/optionalField";
import { signedInAccount } from "./model/organizationOwner";
import { liveSession, NOT_SIGNED_IN, notSignedIn } from "./model/sessions";
import { mintSecret } from "./model/tokens";

const sealedText = v.object({ sealed: v.string(), keyVersion: v.number() });
const resourceTypeRef = v.object({ provider: v.string(), resourceType: v.string() });
const refused = (reason: string) => ({ status: "refused" as const, reason });
const encodeTokenExpiry = Schema.encodeSync(Schema.Struct({ tokenExpiresAt: Schema.OptionFromNullOr(Schema.Number) }));

const gitHostOption = v.object({
  system: v.string(),
  name: v.string(),
  packageName: v.string(),
  mount: v.string(),
  connect: connectDeclaration,
  resourcePermissions: v.array(
    v.object({
      provider: v.string(),
      resourceType: v.string(),
      label: v.string(),
      description: v.string(),
    }),
  ),
});

/** Lists available `git-host` connector options for pre-organization setup (e.g. `+ New` and `jive org create`). */
export const options = query({
  args: { sessionToken: v.string() },
  returns: v.array(gitHostOption),
  handler: async (ctx, { sessionToken }) => {
    Option.getOrThrowWith(await liveSession(ctx.db, sessionToken), notSignedIn);
    return gitHostConnectorOptions().map((spec) => ({
      system: spec.system,
      name: spec.name,
      packageName: spec.packageName,
      mount: spec.mount,
      connect: spec.connect,
      resourcePermissions: spec.resourcePermissions.map((permission) => ({ ...permission })),
    }));
  },
});

const pendingConnectionSummary = v.object({
  id: v.id("pendingGitHostConnections"),
  system: v.string(),
  mount: v.string(),
  packageName: v.string(),
  account: v.object({ id: v.string(), name: v.string() }),
  expiresAt: v.number(),
  attachedOrganizationId: v.optional(v.id("organizations")),
});

/** Lists the signed-in account's live, unexpired pending `git-host` connections (metadata only, never credentials). */
export const list = query({
  args: { sessionToken: v.string() },
  returns: v.array(pendingConnectionSummary),
  handler: async (ctx, { sessionToken }) => {
    const { accountId } = Option.getOrThrowWith(await liveSession(ctx.db, sessionToken), notSignedIn);
    const now = Date.now();
    const rows = await ctx.db
      .query("pendingGitHostConnections")
      .withIndex("by_account", (q) => q.eq("accountId", accountId))
      .take(64);
    return rows
      .filter((row) => row.expiresAt > now)
      .map((row) => ({
        id: row._id,
        system: row.system,
        mount: row.mount,
        packageName: row.packageName,
        account: row.account,
        expiresAt: row.expiresAt,
        ...optionalField("attachedOrganizationId", Option.fromUndefinedOr(row.organizationId)),
      }));
  },
});

/** Deletes an unattached pending `git-host` connection owned by the caller. */
export const cancel = mutation({
  args: { sessionToken: v.string(), pendingConnectionId: v.id("pendingGitHostConnections") },
  returns: v.null(),
  handler: async (ctx, { sessionToken, pendingConnectionId }) => {
    const { accountId } = Option.getOrThrowWith(await liveSession(ctx.db, sessionToken), notSignedIn);
    const maybeRow = Option.fromNullOr(await ctx.db.get(pendingConnectionId));
    if (Option.isNone(maybeRow) || maybeRow.value.accountId !== accountId) {
      throw new ConvexError("This pending git-host connection is unavailable.");
    }
    if (Option.isSome(Option.fromUndefinedOr(maybeRow.value.organizationId))) {
      throw new ConvexError("This pending git-host connection is already attached to an organization.");
    }
    await ctx.db.delete(pendingConnectionId);
  },
});

export const sessionAccount = internalQuery({
  args: { sessionToken: v.string() },
  returns: v.union(v.null(), v.id("accounts")),
  handler: async (ctx, { sessionToken }) => Option.match(await signedInAccount(ctx.db, sessionToken), { onNone: () => {}, onSome: ({ _id }) => _id }),
});

export const storeSignIn = internalMutation({
  args: {
    accountId: v.id("accounts"),
    system: v.string(),
    requestId: v.string(),
    sealedDeviceCode: sealedText,
    verificationUrl: v.string(),
    userCode: v.string(),
    pollAfterMs: v.number(),
    expiresAt: v.number(),
  },
  returns: v.id("pendingGitHostSignIns"),
  handler: async (ctx, args) => {
    const existing = await ctx.db
      .query("pendingGitHostSignIns")
      .withIndex("by_account_and_system", (q) => q.eq("accountId", args.accountId).eq("system", args.system))
      .take(16);
    for (const row of existing) await ctx.db.delete(row._id);
    const id = await ctx.db.insert("pendingGitHostSignIns", { ...args, createdAt: Date.now() });
    await ctx.scheduler.runAt(args.expiresAt, internal.pendingGitHostConnections.deleteSignIn, { id });
    return id;
  },
});

export const deleteSignIn = internalMutation({
  args: { id: v.id("pendingGitHostSignIns") },
  returns: v.null(),
  handler: async (ctx, { id }) => {
    if (Option.isSome(Option.fromNullOr(await ctx.db.get(id)))) await ctx.db.delete(id);
  },
});

const storedSignIn = v.object({
  id: v.id("pendingGitHostSignIns"),
  accountId: v.id("accounts"),
  system: v.string(),
  requestId: v.string(),
  sealedDeviceCode: sealedText,
  verificationUrl: v.string(),
  userCode: v.string(),
  pollAfterMs: v.number(),
  expiresAt: v.number(),
});

export const readSignIn = internalQuery({
  args: { accountId: v.id("accounts"), system: v.string(), requestId: v.string() },
  returns: v.union(v.null(), storedSignIn),
  handler: async (ctx, { accountId, system, requestId }) => {
    const maybeRow = Option.filter(
      Option.fromNullOr(
        await ctx.db
          .query("pendingGitHostSignIns")
          .withIndex("by_request_id", (q) => q.eq("requestId", requestId))
          .unique(),
      ),
      (row) => row.accountId === accountId && row.system === system,
    );
    return Option.match(maybeRow, {
      onNone: () => {},
      onSome: (row) => ({
        id: row._id,
        accountId: row.accountId,
        system: row.system,
        requestId: row.requestId,
        sealedDeviceCode: row.sealedDeviceCode,
        verificationUrl: row.verificationUrl,
        userCode: row.userCode,
        pollAfterMs: row.pollAfterMs,
        expiresAt: row.expiresAt,
      }),
    });
  },
});

export const bumpSignInPoll = internalMutation({
  args: { id: v.id("pendingGitHostSignIns"), pollAfterMs: v.number() },
  returns: v.null(),
  handler: async (ctx, { id, pollAfterMs }) => {
    if (Option.isSome(Option.fromNullOr(await ctx.db.get(id)))) await ctx.db.patch(id, { pollAfterMs });
  },
});

export const completeSignIn = internalMutation({
  args: {
    signInId: v.id("pendingGitHostSignIns"),
    accountId: v.id("accounts"),
    system: v.string(),
    mount: v.string(),
    packageName: v.string(),
    account: v.object({ id: v.string(), name: v.string() }),
    sealed: sealedText,
    tokenExpiresAt: v.union(v.number(), v.null()),
    refreshable: v.boolean(),
    resources: v.array(resourceTypeRef),
  },
  returns: v.id("pendingGitHostConnections"),
  handler: async (ctx, { signInId, ...fields }) => {
    const maybeSignIn = Option.fromNullOr(await ctx.db.get(signInId));
    if (Option.isSome(maybeSignIn)) await ctx.db.delete(signInId);
    const now = Date.now();
    const expiresAt = now + PENDING_CONNECTION_TTL_MS;
    const id = await ctx.db.insert("pendingGitHostConnections", {
      ...fields,
      createdAt: now,
      expiresAt,
    });
    await ctx.scheduler.runAt(expiresAt, internal.pendingGitHostConnections.deleteConnection, { id });
    return id;
  },
});

export const deleteConnection = internalMutation({
  args: { id: v.id("pendingGitHostConnections") },
  returns: v.null(),
  handler: async (ctx, { id }) => {
    if (Option.isSome(Option.fromNullOr(await ctx.db.get(id)))) await ctx.db.delete(id);
  },
});

const ownedConnection = v.object({
  id: v.id("pendingGitHostConnections"),
  accountId: v.id("accounts"),
  system: v.string(),
  mount: v.string(),
  packageName: v.string(),
  account: v.object({ id: v.string(), name: v.string() }),
  sealed: sealedText,
  expiresAt: v.number(),
  organizationId: v.optional(v.id("organizations")),
});

/** Reads a pending connection owned by the caller's live session; returns null if unknown, expired, or another account's. */
export const readOwnedConnection = internalQuery({
  args: { sessionToken: v.string(), pendingConnectionId: v.id("pendingGitHostConnections") },
  returns: v.union(v.object({ status: v.literal("ok"), connection: ownedConnection }), v.object({ status: v.literal("refused"), reason: v.string() })),
  handler: async (ctx, { sessionToken, pendingConnectionId }) => {
    const maybeAccount = await signedInAccount(ctx.db, sessionToken);
    if (Option.isNone(maybeAccount)) return refused(NOT_SIGNED_IN);
    const maybeRow = Option.fromNullOr(await ctx.db.get(pendingConnectionId));
    if (Option.isNone(maybeRow) || maybeRow.value.accountId !== maybeAccount.value._id) {
      return refused("This pending git-host connection is unavailable.");
    }
    const row = maybeRow.value;
    if (row.expiresAt <= Date.now()) {
      return refused("This pending git-host connection has expired. Sign in again.");
    }
    return {
      status: "ok" as const,
      connection: {
        id: row._id,
        accountId: row.accountId,
        system: row.system,
        mount: row.mount,
        packageName: row.packageName,
        account: row.account,
        sealed: row.sealed,
        expiresAt: row.expiresAt,
        ...optionalField("organizationId", Option.fromUndefinedOr(row.organizationId)),
      },
    };
  },
});

/** Starts a pending `git-host` connector sign-in flow using the same protocol as organization connectors. */
export const startSignIn = action({
  args: { sessionToken: v.string(), system: v.string(), inputs: v.optional(connectorInputs) },
  returns: signInResult,
  handler: async (ctx, { sessionToken, system, ...asked }): Promise<SignInResult> => {
    const maybeAccountId: Option.Option<Id<"accounts">> = Option.fromNullOr(
      await ctx.runQuery(internal.pendingGitHostConnections.sessionAccount, { sessionToken }),
    );
    if (Option.isNone(maybeAccountId)) return refused(NOT_SIGNED_IN);
    const maybeSpec = gitHostConnectorFor(system);
    if (Option.isNone(maybeSpec)) return unavailable;
    const spec = maybeSpec.value;
    const inputs = Option.getOrElse(Option.fromUndefinedOr(asked.inputs), () => ({}));
    if (!validConnectorInputs(spec.connect, inputs)) return refused("Enter the requested connector inputs.");
    if (spec.system !== "github") return unavailable;

    const started = await startGitHubDeviceSignIn();
    if (started.status === "refused") return started;

    const requestId = mintSecret("");
    const maybeSealed = await sealPendingDeviceCode({
      accountId: maybeAccountId.value,
      system: spec.system,
      requestId,
      deviceCode: started.deviceCode,
    });
    if (Option.isNone(maybeSealed)) return unavailable;

    await ctx.runMutation(internal.pendingGitHostConnections.storeSignIn, {
      accountId: maybeAccountId.value,
      system: spec.system,
      requestId,
      sealedDeviceCode: maybeSealed.value,
      verificationUrl: started.verificationUrl,
      userCode: started.userCode,
      pollAfterMs: started.pollAfterMs,
      expiresAt: started.expiresAt,
    });

    return {
      status: "waiting",
      requestId,
      step: {
        kind: "device-code",
        verificationUrl: started.verificationUrl,
        userCode: started.userCode,
        expiresAt: started.expiresAt,
        pollAfterMs: started.pollAfterMs,
      },
    };
  },
});

/** Polls an in-flight pending `git-host` connector sign-in. On completion, stores the sealed 30-minute pending connection. */
export const pollSignIn = action({
  args: { sessionToken: v.string(), system: v.string(), requestId: v.string() },
  returns: signInResult,
  handler: async (ctx, { sessionToken, system, requestId }): Promise<SignInResult> => {
    const maybeAccountId: Option.Option<Id<"accounts">> = Option.fromNullOr(
      await ctx.runQuery(internal.pendingGitHostConnections.sessionAccount, { sessionToken }),
    );
    if (Option.isNone(maybeAccountId)) return refused(NOT_SIGNED_IN);
    const maybeSpec = gitHostConnectorFor(system);
    if (Option.isNone(maybeSpec)) return unavailable;
    const spec = maybeSpec.value;

    const maybeRow: Option.Option<Infer<typeof storedSignIn>> = Option.fromNullOr(
      await ctx.runQuery(internal.pendingGitHostConnections.readSignIn, {
        accountId: maybeAccountId.value,
        system: spec.system,
        requestId,
      }),
    );
    if (Option.isNone(maybeRow)) return unavailable;
    const row = maybeRow.value;
    if (row.expiresAt <= Date.now()) {
      await ctx.runMutation(internal.pendingGitHostConnections.deleteSignIn, { id: row.id });
      return expired;
    }
    const maybeDeviceCode = await openPendingDeviceCode({
      sealed: row.sealedDeviceCode,
      accountId: row.accountId,
      system: row.system,
      requestId: row.requestId,
    });
    if (Option.isNone(maybeDeviceCode)) return unavailable;

    const polled = await pollGitHubDeviceSignIn(maybeDeviceCode.value);
    switch (polled.status) {
      case "pending": {
        const pollAfterMs = polled.slowDown ? row.pollAfterMs + 5000 : row.pollAfterMs;
        if (polled.slowDown) {
          await ctx.runMutation(internal.pendingGitHostConnections.bumpSignInPoll, { id: row.id, pollAfterMs });
        }
        return {
          status: "waiting",
          requestId: row.requestId,
          step: {
            kind: "device-code",
            verificationUrl: row.verificationUrl,
            userCode: row.userCode,
            expiresAt: row.expiresAt,
            pollAfterMs,
          },
        };
      }
      case "expired":
        await ctx.runMutation(internal.pendingGitHostConnections.deleteSignIn, { id: row.id });
        return expired;
      case "denied":
      case "refused":
        await ctx.runMutation(internal.pendingGitHostConnections.deleteSignIn, { id: row.id });
        return refused(polled.reason);
      case "connected": {
        const maybeSealed = await sealPendingCredential({
          accountId: row.accountId,
          system: spec.system,
          blob: polled.blob,
        });
        if (Option.isNone(maybeSealed)) return unavailable;
        const connectionId: Id<"pendingGitHostConnections"> = await ctx.runMutation(internal.pendingGitHostConnections.completeSignIn, {
          signInId: row.id,
          accountId: row.accountId,
          system: spec.system,
          mount: spec.mount,
          packageName: spec.packageName,
          account: polled.account,
          sealed: maybeSealed.value,
          ...encodeTokenExpiry({ tokenExpiresAt: polled.maybeTokenExpiresAt }),
          refreshable: polled.refreshable,
          resources: spec.resources.map((resource) => ({ ...resource })),
        });
        return { status: "completed", step: { kind: "done", connectionId } };
      }
    }
  },
});

const listRepositoriesResult = v.union(
  v.object({
    status: v.literal("ok"),
    account: v.object({ id: v.string(), name: v.string() }),
    repositories: v.array(pendingRepository),
  }),
  v.object({ status: v.literal("refused"), reason: v.string() }),
);

/**
 * Lists repositories accessible to the caller's pending `git-host` connection.
 * Supports both personal GitHub accounts (via `/user/repos?affiliation=owner`) and GitHub organizations,
 * never failing with 404 on personal accounts.
 */
export const listRepositories = action({
  args: {
    sessionToken: v.string(),
    pendingConnectionId: v.id("pendingGitHostConnections"),
    owner: v.optional(v.string()),
  },
  returns: listRepositoriesResult,
  handler: async (ctx, { sessionToken, pendingConnectionId, ...asked }): Promise<Infer<typeof listRepositoriesResult>> => {
    const owned = await ctx.runQuery(internal.pendingGitHostConnections.readOwnedConnection, {
      sessionToken,
      pendingConnectionId,
    });
    if (owned.status === "refused") return owned;
    const { connection } = owned;
    const maybeBlob = await openPendingCredential({
      sealed: connection.sealed,
      accountId: connection.accountId,
      system: connection.system,
    });
    if (Option.isNone(maybeBlob)) return refused("The pending git-host credential could not be opened.");
    const maybeToken = accessTokenOfBlob(maybeBlob.value);
    if (Option.isNone(maybeToken)) return refused("The pending git-host credential is invalid.");

    const listed = await listGitHubRepositories({
      accessToken: maybeToken.value,
      accountLogin: connection.account.name,
      maybeOwnerFilter: Option.fromUndefinedOr(asked.owner),
    });
    if (listed.status === "refused") return listed;
    return {
      status: "ok",
      account: connection.account,
      repositories: [...listed.repositories],
    };
  },
});

/** Scheduled belt-and-suspenders sweep deleting any expired pending sign-ins or connections. */
export const pruneExpired = internalMutation({
  args: {},
  returns: v.object({ signIns: v.number(), connections: v.number() }),
  handler: async (ctx) => {
    const now = Date.now();
    const expiredSignIns = await ctx.db
      .query("pendingGitHostSignIns")
      .withIndex("by_expiry", (q) => q.lte("expiresAt", now))
      .take(256);
    for (const row of expiredSignIns) await ctx.db.delete(row._id);

    const expiredConnections = await ctx.db
      .query("pendingGitHostConnections")
      .withIndex("by_expiry", (q) => q.lte("expiresAt", now))
      .take(256);
    for (const row of expiredConnections) await ctx.db.delete(row._id);

    return { signIns: expiredSignIns.length, connections: expiredConnections.length };
  },
});
