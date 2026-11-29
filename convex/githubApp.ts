import { v } from "convex/values";
import { Effect, Option } from "effect";
import { internal } from "./_generated/api";
import { internalAction, internalMutation, internalQuery, type ActionCtx } from "./_generated/server";
import {
  JIVE_GITHUB_OWNER,
  convertManifestCode,
  githubAppJwt,
  listInstallations,
  pkcs8FromGithubPem,
  type GithubInstallation,
} from "./model/githubApp";
import { openWithDeploymentKey, sealWithDeploymentKey } from "./model/sealing";

/**
 * Jive's GitHub App, created through GitHub's manifest flow: `GET /github-app` (`http.ts`) sends a person with the
 * manifest to GitHub's "Create GitHub App" page for the jive-sh organization, GitHub sends them back to
 * `GET /github-app/created` with a code, and `createFromManifestCode` exchanges it for the app's id and private key,
 * which it seals and stores. It stores an app only once, and only one the jive-sh GitHub organization owns, so a code
 * for anyone else's app is refused and the stored app is never replaced.
 */

/** The stored app, its key still sealed; null before the manifest flow finished. */
export const sealedApp = internalQuery({
  args: {},
  returns: v.union(v.null(), v.object({ appId: v.number(), slug: v.string(), sealedPrivateKey: v.string(), keyVersion: v.number() })),
  handler: async (ctx) => {
    const app = await ctx.db.query("githubApps").first();
    return app === null ? null : { appId: app.appId, slug: app.slug, sealedPrivateKey: app.sealedPrivateKey, keyVersion: app.keyVersion };
  },
});

/** Stores the app unless one is stored already; answers whether it stored this one. */
export const store = internalMutation({
  args: { appId: v.number(), slug: v.string(), owner: v.object({ id: v.string(), login: v.string() }), sealedPrivateKey: v.string(), keyVersion: v.number() },
  returns: v.boolean(),
  handler: async (ctx, args) => {
    if (await ctx.db.query("githubApps").first() !== null) return false;
    await ctx.db.insert("githubApps", { ...args, createdAt: Date.now() });
    return true;
  },
});

/** Exchanges the code GitHub sent back for the app, and stores it. Never returns or logs the key. */
export const createFromManifestCode = internalAction({
  args: { code: v.string() },
  returns: v.union(
    v.object({ status: v.literal("created"), slug: v.string() }),
    v.object({ status: v.literal("refused"), reason: v.string() }),
  ),
  handler: async (ctx, { code }) => {
    const existing = await ctx.runQuery(internal.githubApp.sealedApp, {});
    if (existing !== null) return { status: "refused" as const, reason: `Jive already holds its GitHub App, ${existing.slug}; it is never replaced` };
    const app = await convertManifestCode(code);
    if (app.owner.id !== JIVE_GITHUB_OWNER.id) {
      return { status: "refused" as const, reason: `the app ${app.slug} belongs to ${app.owner.login}, not ${JIVE_GITHUB_OWNER.login}; Jive's GitHub App is created on ${JIVE_GITHUB_OWNER.login}` };
    }
    const sealed = await Effect.runPromise(sealWithDeploymentKey(pkcs8FromGithubPem(app.pem)));
    const stored = await ctx.runMutation(internal.githubApp.store, {
      appId: app.appId, slug: app.slug, owner: app.owner, sealedPrivateKey: sealed.sealed, keyVersion: sealed.keyVersion,
    });
    if (!stored) return { status: "refused" as const, reason: "another GitHub App was stored meanwhile; it is never replaced" };
    console.log(`stored Jive's GitHub App ${app.slug} (id ${app.appId}) of ${app.owner.login}`);
    return { status: "created" as const, slug: app.slug };
  },
});

/** The stored app's slug and a fresh JWT it authenticates to GitHub with, or none before the app exists. */
export async function githubAppSession(ctx: ActionCtx): Promise<Option.Option<{ readonly slug: string; readonly jwt: string }>> {
  const app = await ctx.runQuery(internal.githubApp.sealedApp, {});
  if (app === null) return Option.none();
  const privateKeyPkcs8 = await Effect.runPromise(openWithDeploymentKey({ sealed: app.sealedPrivateKey, keyVersion: app.keyVersion }));
  return Option.some({ slug: app.slug, jwt: await githubAppJwt({ appId: app.appId, privateKeyPkcs8, nowSeconds: Math.floor(Date.now() / 1000) }) });
}

/** What `GET /github-app` shows: the app and where it is installed, or that it doesn't exist yet. */
export const status = internalAction({
  args: {},
  returns: v.union(
    v.object({ status: v.literal("missing") }),
    v.object({ status: v.literal("created"), slug: v.string(), installations: v.array(v.object({ id: v.string(), login: v.string() })) }),
  ),
  handler: async (ctx) => {
    const maybeApp = await githubAppSession(ctx);
    if (Option.isNone(maybeApp)) return { status: "missing" as const };
    const installations: ReadonlyArray<GithubInstallation> = await listInstallations(maybeApp.value.jwt);
    return { status: "created" as const, slug: maybeApp.value.slug, installations: installations.map(({ account }) => account) };
  },
});
