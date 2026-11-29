import { httpRouter } from "convex/server";
import { Schema } from "effect";
import { internal } from "./_generated/api";
import { httpAction } from "./_generated/server";
import { JIVE_GITHUB_OWNER, githubAppManifest, installUrlFor } from "./model/githubApp";

/**
 * `POST /sign-in-requests` on the deployment's site URL: how `jive-daemon` opens a sign-in request for its machine
 * (`signInRequests:openForMachine`). It is an HTTP route rather than an action only so the server learns the address
 * the request came from, which Convex gives an HTTP action in its forwarding headers and gives an action not at all.
 */

const OpenForMachineBody = Schema.Struct({
  previousSessionToken: Schema.optionalKey(Schema.String),
  machine: Schema.Struct({ publicKey: Schema.String, osName: Schema.String, keyStorage: Schema.String }),
  signedAt: Schema.Number,
  signature: Schema.String,
  callers: Schema.Array(Schema.Struct({ programs: Schema.Array(Schema.String) })),
});
const decodeBody = Schema.decodeUnknownOption(OpenForMachineBody);

/** The client's address: the first `x-forwarded-for` entry Convex's edge adds, or none. */
export function clientAddressOf(headers: Headers): string | undefined {
  const forwarded = headers.get("x-forwarded-for");
  const first = forwarded === null ? "" : forwarded.split(",")[0]!.trim();
  if (first !== "") return first.slice(0, 64);
  const real = headers.get("x-real-ip");
  return real === null || real.trim() === "" ? undefined : real.trim().slice(0, 64);
}

const http = httpRouter();

http.route({
  path: "/sign-in-requests",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const maybeBody = decodeBody(await request.json().catch(() => null));
    if (maybeBody._tag === "None") return Response.json({ status: "refused", reason: "that is not a sign-in request of this server's shape; upgrade jive" }, { status: 400 });
    const body = maybeBody.value;
    const ipAddress = clientAddressOf(request.headers);
    const outcome = await ctx.runAction(internal.signInRequests.openForMachine, {
      ...(body.previousSessionToken === undefined ? {} : { previousSessionToken: body.previousSessionToken }),
      machine: body.machine,
      signedAt: body.signedAt,
      signature: body.signature,
      callers: body.callers.map(({ programs }) => ({ programs: [...programs] })),
      ...(ipAddress === undefined ? {} : { ipAddress }),
    });
    return Response.json(outcome, { status: outcome.status === "opened" ? 200 : 403 });
  }),
});

/**
 * Jive's GitHub App (`githubApp.ts`): `GET /github-app` is the link a person opens to create it, which posts the
 * manifest to GitHub's "Create GitHub App" page for the jive-sh organization, and once it exists shows where it is
 * installed and the link to install it. GitHub sends the person back to `GET /github-app/created` with the code.
 */

const escapeHtml = (text: string): string =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");

function page(input: { readonly title: string; readonly body: string; readonly status?: number }): Response {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(input.title)}</title>`
    + `<style>body{font-family:system-ui,sans-serif;max-width:40rem;margin:3rem auto;padding:0 1rem;line-height:1.5}button{font-size:1rem;padding:.5rem 1rem}</style></head>`
    + `<body><h1>${escapeHtml(input.title)}</h1>${input.body}</body></html>`;
  return new Response(html, { status: input.status ?? 200, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
}

function installedPage(input: { readonly slug: string; readonly installations: ReadonlyArray<{ readonly login: string }>; readonly title: string }): Response {
  const installed = input.installations.length === 0
    ? "<p>It is not installed on any GitHub organization yet.</p>"
    : `<p>Installed on: ${input.installations.map(({ login }) => `<strong>${escapeHtml(login)}</strong>`).join(", ")}.</p>`;
  return page({
    title: input.title,
    body: `<p>Jive's GitHub App is <a href="https://github.com/apps/${escapeHtml(input.slug)}">${escapeHtml(input.slug)}</a>.</p>${installed}`
      + `<p><a href="${escapeHtml(installUrlFor(input.slug))}">Install it on a GitHub organization</a>, once per organization.</p>`,
  });
}

http.route({
  path: "/github-app",
  method: "GET",
  handler: httpAction(async (ctx) => {
    const current = await ctx.runAction(internal.githubApp.status, {});
    if (current.status === "created") return installedPage({ slug: current.slug, installations: current.installations, title: "Jive's GitHub App" });
    const siteUrl = process.env.CONVEX_SITE_URL;
    if (siteUrl === undefined) return page({ title: "Jive's GitHub App", body: "<p>This deployment has no CONVEX_SITE_URL.</p>", status: 500 });
    const manifest = JSON.stringify(githubAppManifest({ siteUrl }));
    const action = `https://github.com/organizations/${encodeURIComponent(JIVE_GITHUB_OWNER.login)}/settings/apps/new`;
    return page({
      title: "Create Jive's GitHub App",
      body: `<p>Taking you to GitHub to create Jive's GitHub App on ${escapeHtml(JIVE_GITHUB_OWNER.login)}. There, press <strong>Create GitHub App</strong>.</p>`
        + `<form id="manifest" method="post" action="${escapeHtml(action)}"><input type="hidden" name="manifest" value="${escapeHtml(manifest)}">`
        + `<button type="submit">Continue to GitHub</button></form><script>document.getElementById("manifest").submit()</script>`,
    });
  }),
});

http.route({
  path: "/github-app/created",
  method: "GET",
  handler: httpAction(async (ctx, request) => {
    const code = new URL(request.url).searchParams.get("code");
    if (code === null || code === "") return page({ title: "Jive's GitHub App", body: "<p>GitHub sent no code back.</p>", status: 400 });
    const created = await ctx.runAction(internal.githubApp.createFromManifestCode, { code });
    if (created.status === "refused") return page({ title: "Jive's GitHub App", body: `<p>${escapeHtml(created.reason)}.</p>`, status: 409 });
    return installedPage({ slug: created.slug, installations: [], title: "Jive's GitHub App is created" });
  }),
});

export default http;
