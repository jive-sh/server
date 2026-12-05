import { ConvexError, v, type Infer } from "convex/values";
import { Effect, Option } from "effect";
import { components, internal } from "./_generated/api";
import { action, internalAction, internalMutation, internalQuery, query } from "./_generated/server";
import { billingStatus, managedCreation, managedCreationOf, managedOrganizationsNeedBilling } from "./model/billing";
import { memberOf } from "./model/memberOrganization";
import { usernameOf } from "./model/usernames";
import { signBillingAccessToken } from "./model/billingAccessToken";
import { BILLING_ORGANIZATION, isPlausibleBillingStatusToken, ORGANIZATION_JWKS_PATH, siteUrlOf, verifyBillingStatusToken } from "./model/billingStatusToken";
import { parseConnectionKey } from "./model/sealing";
import { NOT_SIGNED_IN, resolveSession } from "./model/sessions";

/**
 * Billing details before a managed organization (`model/billing.ts`). The app reads what the signed-in account may
 * create and its billing status here, gets a token for Jive's billing organization's server, which saves its card with
 * the payment provider, and that server reports each change of status back through `POST /billing-status`.
 */

const BILLING_UNAVAILABLE = "Billing details aren't available yet.";

/**
 * What the signed-in account sees of billing: whether managed organizations need billing details, whether it may create
 * one now, its billing status as Jive's billing organization last reported it (absent until it reports one), and, while
 * billing details are required, the address of that organization's server, where the app saves and shows its card.
 */
export const mine = query({
  args: { sessionToken: v.string() },
  returns: v.object({ required: v.boolean(), managed: managedCreation, status: v.optional(billingStatus), server: v.optional(v.string()) }),
  handler: async (ctx, { sessionToken }) => {
    const session = await resolveSession(ctx.db, sessionToken);
    const account = session === null ? null : await ctx.db.get(session.accountId);
    if (account === null) throw new ConvexError(NOT_SIGNED_IN);
    const required = await managedOrganizationsNeedBilling(ctx.db);
    const billingOrganization = required ? await ctx.db.query("organizations").withIndex("by_name", (q) => q.eq("name", BILLING_ORGANIZATION)).unique() : null;
    const server = billingOrganization?.convexServer?.url;
    return {
      required,
      managed: await managedCreationOf(ctx.db, account),
      ...(account.billing === undefined ? {} : { status: account.billing.status }),
      ...(server === undefined ? {} : { server }),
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
    const { account, organization } = await memberOf(ctx.db, { session: await resolveSession(ctx.db, sessionToken), name });
    if (organization.convexServer?.hosting !== "managed") return { kind: "none" as const };
    const paying = organization.paidByAccountId === undefined ? null : await ctx.db.get(organization.paidByAccountId);
    if (paying === null) return { kind: "jive" as const };
    return { kind: "account" as const, username: usernameOf(paying), you: paying._id === account._id };
  },
});

/** Jive's billing organization's server: its Convex address the app calls, and its site, where it publishes its key. */
export const billingServer = internalQuery({
  args: {},
  returns: v.union(v.null(), v.object({ url: v.string(), siteUrl: v.string() })),
  handler: async (ctx) => {
    const organization = await ctx.db.query("organizations").withIndex("by_name", (q) => q.eq("name", BILLING_ORGANIZATION)).unique();
    const url = organization?.convexServer?.hosting === "managed" ? organization.convexServer.url : undefined;
    const siteUrl = url === undefined ? Option.none() : siteUrlOf(url);
    return url === undefined || Option.isNone(siteUrl) ? null : { url, siteUrl: siteUrl.value };
  },
});

const accessTokenAuthorityAnswer = v.object({ account: v.id("accounts"), sessionExpiresAt: v.number(), required: v.boolean() });

export const accessTokenAuthority = internalQuery({
  args: { sessionToken: v.string() },
  returns: accessTokenAuthorityAnswer,
  handler: async (ctx, { sessionToken }) => {
    const session = await resolveSession(ctx.db, sessionToken);
    if (session === null) throw new ConvexError(NOT_SIGNED_IN);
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
    if (!authority.required) throw new ConvexError(BILLING_UNAVAILABLE);
    const server = await ctx.runQuery(internal.billing.billingServer, {});
    const signingKey = await ctx.runAction(components.accountKeys.accessTokenSigningKey.ensure, {}).catch(() => null);
    if (server === null || signingKey === null) throw new ConvexError(BILLING_UNAVAILABLE);
    const result = await Effect.runPromise(Effect.result(Effect.gen(function* () {
      const sealingKey = yield* parseConnectionKey(process.env.CONNECTION_KEY);
      return yield* signBillingAccessToken({ ...authority, signingKey, sealingKey, organization: BILLING_ORGANIZATION, now: Date.now() });
    })));
    if (result._tag === "Failure") throw new ConvexError(BILLING_UNAVAILABLE);
    // Read again after signing, as organizations:accessToken does: a session ended or a key replaced meanwhile refuses.
    const latest: Infer<typeof accessTokenAuthorityAnswer> = await ctx.runQuery(internal.billing.accessTokenAuthority, { sessionToken });
    const latestKey = await ctx.runQuery(components.accountKeys.accessTokenSigningKey.active, {});
    if (latest.account !== authority.account || !latest.required || result.success.expiresAt > latest.sessionExpiresAt
      || latestKey?.keyId !== signingKey.keyId || latestKey.sealed !== signingKey.sealed) throw new ConvexError(BILLING_UNAVAILABLE);
    return { ...result.success, server: server.url };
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
    const server = await ctx.runQuery(internal.billing.billingServer, {});
    if (server === null || !isPlausibleBillingStatusToken({ token, issuer: server.siteUrl, now: Date.now() })) return "refused";
    const jwks = await fetch(server.siteUrl + ORGANIZATION_JWKS_PATH).then((response) => response.ok ? response.json() : null).catch(() => null);
    const report = await verifyBillingStatusToken({ token, issuer: server.siteUrl, jwks, now: Date.now() });
    if (Option.isNone(report)) return "refused";
    return await ctx.runMutation(internal.billing.recordStatus, report.value);
  },
});

/** Records an account's billing status, unless a change the provider recorded later is already recorded. */
export const recordStatus = internalMutation({
  args: { account: v.string(), status: billingStatus, changedAt: v.number() },
  returns: v.union(v.literal("recorded"), v.literal("stale"), v.literal("refused")),
  handler: async (ctx, { account, status, changedAt }) => {
    const accountId = ctx.db.normalizeId("accounts", account);
    const row = accountId === null ? null : await ctx.db.get(accountId);
    if (row === null) return "refused" as const;
    // Two changes the provider recorded at the same moment can't be ordered, so the first one recorded stands.
    if (row.billing !== undefined && (row.billing.changedAt > changedAt || (row.billing.changedAt === changedAt && row.billing.status !== status))) return "stale" as const;
    await ctx.db.patch(row._id, { billing: { status, changedAt } });
    return "recorded" as const;
  },
});

/** Turns the requirement for billing details before a managed organization on or off. Run by a deployment admin. */
export const setManagedOrganizationsNeedBilling = internalMutation({
  args: { required: v.boolean() },
  returns: v.null(),
  handler: async (ctx, { required }) => {
    const row = await ctx.db.query("platformSettings").first();
    if (row === null) await ctx.db.insert("platformSettings", { managedOrganizationsNeedBilling: required });
    else await ctx.db.patch(row._id, { managedOrganizationsNeedBilling: required });
    return null;
  },
});
