import { ConvexError, v, type Infer } from "convex/values";
import { Effect, Option, Result } from "effect";
import { components, internal } from "./_generated/api";
import { action, internalAction, internalMutation, internalQuery, query, type DatabaseReader } from "./_generated/server";
import { billingStatus, managedCreation, managedCreationOf, managedOrganizationsNeedBilling } from "./model/billing";
import { managedServerOf } from "./model/convexServers";
import { documentOf } from "./model/documents";
import { memberOf } from "./model/memberOrganization";
import { optionalField } from "./model/optionalField";
import { organizationNamed } from "./model/organizationMembership";
import { signedInAccount } from "./model/organizationOwner";
import { usernameOf } from "./model/usernames";
import { signBillingAccessToken } from "./model/billingAccessToken";
import { BILLING_ORGANIZATION, publishedKeysOf, readBillingStatusToken, siteUrlOf, verifyBillingStatusToken } from "./model/billingStatusToken";
import { deploymentKey } from "./model/sealing";
import { liveSession, notSignedIn } from "./model/sessions";

/**
 * Billing details before a managed organization (`model/billing.ts`). The app reads what the signed-in account may
 * create and its billing status here, gets a token for Jive's billing organization's server, which saves its card with
 * the payment provider, and that server reports each change of status back through `POST /billing-status`.
 */

const billingUnavailable = () => new ConvexError("Billing details aren't available yet.");

/** Jive's billing organization's server; none before it has one. */
const billingOrganizationServer = async (db: DatabaseReader) =>
  Option.flatMapNullishOr(await organizationNamed(db, BILLING_ORGANIZATION), (organization) => organization.convexServer);

/**
 * What the signed-in account sees of billing: whether managed organizations need billing details, whether it may create
 * one now, its billing status as Jive's billing organization last reported it (absent until it reports one), and, while
 * billing details are required, the address of that organization's server, where the app saves and shows its card.
 */
export const mine = query({
  args: { sessionToken: v.string() },
  returns: v.object({ required: v.boolean(), managed: managedCreation, status: v.optional(billingStatus), server: v.optional(v.string()) }),
  handler: async (ctx, { sessionToken }) => {
    const account = Option.getOrThrowWith(await signedInAccount(ctx.db, sessionToken), notSignedIn);
    const required = await managedOrganizationsNeedBilling(ctx.db);
    const maybeServer = required ? await billingOrganizationServer(ctx.db) : Option.none();
    return {
      required,
      managed: await managedCreationOf(ctx.db, account),
      ...optionalField(
        "status",
        Option.map(Option.fromUndefinedOr(account.billing), ({ status }) => status),
      ),
      ...optionalField(
        "server",
        Option.map(maybeServer, ({ url }) => url),
      ),
    };
  },
});

/**
 * Who pays for an organization's server, for its members: `none` when it isn't managed, `jive` when Jive pays (a platform
 * admin created it, or it predates billing), or the paying account's username and whether it is the caller's.
 */
export const payer = query({
  args: { sessionToken: v.string(), name: v.string() },
  returns: v.union(
    v.object({ kind: v.literal("none") }),
    v.object({ kind: v.literal("jive") }),
    v.object({ kind: v.literal("account"), username: v.string(), you: v.boolean() }),
  ),
  handler: async (ctx, { sessionToken, name }) => {
    const { account, organization } = await memberOf(ctx.db, { maybeSession: await liveSession(ctx.db, sessionToken), name });
    if (Option.isNone(managedServerOf(Option.fromUndefinedOr(organization.convexServer)))) return { kind: "none" as const };
    return Option.match(await documentOf(ctx.db, Option.fromUndefinedOr(organization.paidByAccountId)), {
      onNone: () => ({ kind: "jive" as const }),
      onSome: (paying) => ({ kind: "account" as const, username: usernameOf(paying), you: paying._id === account._id }),
    });
  },
});

/** Jive's billing organization's server: its Convex address the app calls, and its site, where it publishes its key. */
export const billingServer = internalQuery({
  args: {},
  returns: v.union(v.null(), v.object({ url: v.string(), siteUrl: v.string() })),
  handler: async (ctx) => {
    const maybeUrl = Option.map(managedServerOf(await billingOrganizationServer(ctx.db)), ({ url }) => url);
    return Option.match(Option.all({ url: maybeUrl, siteUrl: Option.flatMap(maybeUrl, siteUrlOf) }), { onNone: () => {}, onSome: (server) => server });
  },
});

const accessTokenAuthorityAnswer = v.object({ account: v.id("accounts"), sessionExpiresAt: v.number(), required: v.boolean() });

export const accessTokenAuthority = internalQuery({
  args: { sessionToken: v.string() },
  returns: accessTokenAuthorityAnswer,
  handler: async (ctx, { sessionToken }) => {
    const session = Option.getOrThrowWith(await liveSession(ctx.db, sessionToken), notSignedIn);
    return { account: session.accountId, sessionExpiresAt: session.expiresAt, required: await managedOrganizationsNeedBilling(ctx.db) };
  },
});

/**
 * A token for Jive's billing organization's server (`model/billingAccessToken.ts`), for any signed-in account, with that
 * server's address. It lasts ten minutes or until the session ends, if sooner. Refused while billing details aren't
 * required, so nothing reaches that server before the requirement is on.
 */
export const accessToken = action({
  args: { sessionToken: v.string() },
  returns: v.object({ token: v.string(), expiresAt: v.number(), server: v.string() }),
  handler: async (ctx, { sessionToken }): Promise<{ token: string; expiresAt: number; server: string }> => {
    const authority: Infer<typeof accessTokenAuthorityAnswer> = await ctx.runQuery(internal.billing.accessTokenAuthority, { sessionToken });
    if (!authority.required) throw billingUnavailable();
    const server = Option.getOrThrowWith(Option.fromNullOr(await ctx.runQuery(internal.billing.billingServer, {})), billingUnavailable);
    const signed = await Effect.runPromise(
      Effect.result(
        Effect.gen(function* () {
          const signingKey = yield* Effect.tryPromise(() => ctx.runAction(components.accountKeys.accessTokenSigningKey.ensure, {}));
          const sealingKey = yield* deploymentKey();
          const token = yield* signBillingAccessToken({ ...authority, signingKey, sealingKey, organization: BILLING_ORGANIZATION, now: Date.now() });
          return { token, signingKey };
        }),
      ),
    );
    if (Result.isFailure(signed)) throw billingUnavailable();
    const { token, signingKey } = signed.success;
    // Read again after signing, as organizations:accessToken does: a session ended or a key replaced meanwhile refuses.
    const latest: Infer<typeof accessTokenAuthorityAnswer> = await ctx.runQuery(internal.billing.accessTokenAuthority, { sessionToken });
    const maybeLatestKey = Option.fromNullOr(await ctx.runQuery(components.accountKeys.accessTokenSigningKey.active, {}));
    const isSameKey = Option.exists(maybeLatestKey, ({ keyId, sealed }) => keyId === signingKey.keyId && sealed === signingKey.sealed);
    if (latest.account !== authority.account || !latest.required || token.expiresAt > latest.sessionExpiresAt || !isSameKey) throw billingUnavailable();
    return { ...token, server: server.url };
  },
});

/**
 * A billing status report from `POST /billing-status`: recorded when it checks against the key Jive's billing
 * organization's server publishes (`model/billingStatusToken.ts`), refused otherwise.
 */
export const receiveStatus = internalAction({
  args: { token: v.string() },
  returns: v.union(v.literal("recorded"), v.literal("stale"), v.literal("refused")),
  handler: async (ctx, { token }): Promise<"recorded" | "stale" | "refused"> => {
    const maybeServer = Option.fromNullOr(await ctx.runQuery(internal.billing.billingServer, {}));
    if (Option.isNone(maybeServer)) return "refused";
    const { siteUrl } = maybeServer.value;
    const checked = await Effect.runPromise(
      Effect.result(
        Effect.gen(function* () {
          const plausible = yield* readBillingStatusToken({ token, issuer: siteUrl, now: Date.now() });
          return yield* verifyBillingStatusToken({ token: plausible, jwks: yield* publishedKeysOf(siteUrl) });
        }),
      ),
    );
    if (Result.isFailure(checked)) return "refused";
    return await ctx.runMutation(internal.billing.recordStatus, checked.success);
  },
});

/** Records an account's billing status, unless a change the provider recorded later is already recorded. */
export const recordStatus = internalMutation({
  args: { account: v.string(), status: billingStatus, changedAt: v.number() },
  returns: v.union(v.literal("recorded"), v.literal("stale"), v.literal("refused")),
  handler: async (ctx, { account, status, changedAt }) => {
    const maybeAccount = await documentOf(ctx.db, Option.fromNullOr(ctx.db.normalizeId("accounts", account)));
    if (Option.isNone(maybeAccount)) return "refused" as const;
    // Two changes the provider recorded at the same moment can't be ordered, so the first one recorded stands.
    const isStale = Option.exists(
      Option.fromUndefinedOr(maybeAccount.value.billing),
      (recorded) => recorded.changedAt > changedAt || (recorded.changedAt === changedAt && recorded.status !== status),
    );
    if (isStale) return "stale" as const;
    await ctx.db.patch(maybeAccount.value._id, { billing: { status, changedAt } });
    return "recorded" as const;
  },
});

/** Turns the requirement for billing details before a managed organization on or off. Run by a deployment admin. */
export const setManagedOrganizationsNeedBilling = internalMutation({
  args: { required: v.boolean() },
  returns: v.null(),
  handler: async (ctx, { required }) => {
    const maybeSettings = Option.fromNullOr(await ctx.db.query("platformSettings").withIndex("by_creation_time").first());
    if (Option.isNone(maybeSettings)) await ctx.db.insert("platformSettings", { managedOrganizationsNeedBilling: required });
    else await ctx.db.patch(maybeSettings.value._id, { managedOrganizationsNeedBilling: required });
  },
});
