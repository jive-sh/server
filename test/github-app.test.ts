import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { ConvexHttpClient } from "convex/browser";
import { createPublicKey, generateKeyPairSync, verify } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { registerAccount } from "./support/accounts";
import { createSoftwarePasskey } from "./support/softwareAuthenticator";
import { SERVER_DIR, TEST_CONNECTION_KEY, TIMEOUT, convex, generateGithubActionsJwks, initLocalDeployment, localSiteUrl, startDevServer, type DevServer } from "./support/localBackend";

/**
 * Jive's GitHub App end to end, inside Convex's runtime: the manifest page, GitHub's code exchanged and the key stored
 * once, and tokens minted for the shared pipeline's deploy job (`connectorCredentials:issue`, GH_PAGES_DEPLOY_TOKEN)
 * and a worker's account (`githubTokens:forReading`). GitHub is a fake served here (`GITHUB_API_URL`), which checks
 * every app JWT against the key it handed over and records every token request. Nothing here reaches GitHub.
 */

const APP_ID = 777;
const SLUG = "jive-connector";
const JIVE_SH = { id: 214628231, login: "jive-sh" };
const OPEN_EMPIRES = { id: 262308468, login: "open-empires" };
/** The repositories the fake app is installed with access to, by owner/name, with their installation. */
const INSTALLED: Record<string, { readonly installationId: number; readonly account: { id: number; login: string } }> = {
  "jive-sh/docs": { installationId: 1, account: JIVE_SH },
  "jive-sh/other": { installationId: 1, account: JIVE_SH },
  "open-empires/aoe2-in-browser": { installationId: 2, account: OPEN_EMPIRES },
};

const appKey = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs1", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });

const github = {
  tokenRequests: [] as Array<{ installationId: number; body: any }>,
  badJwts: 0,
};
let fakeGithub: ReturnType<typeof Bun.serve>;
let signingKey: CryptoKey;
let devServer: DevServer | undefined;
let convexUrl: string;
let siteUrl: string;
const SCRATCH = resolve(SERVER_DIR, ".scratch", "github-app-test");

/** Whether the request carries a JWT the app's key signed, issued by the app, unexpired. */
function appJwtValid(request: Request): boolean {
  const jwt = request.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
  const [header, payload, signature] = jwt.split(".");
  if (header === undefined || payload === undefined || signature === undefined) return false;
  if (!verify("sha256", Buffer.from(`${header}.${payload}`), createPublicKey(appKey.publicKey), Buffer.from(signature, "base64url"))) return false;
  const claims = JSON.parse(Buffer.from(payload, "base64url").toString());
  const now = Math.floor(Date.now() / 1000);
  return claims.iss === String(APP_ID) && claims.iat <= now && claims.exp > now && claims.exp - claims.iat <= 600;
}

async function idToken(claims: Record<string, unknown>): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const payload = {
    iss: "https://token.actions.githubusercontent.com",
    aud: "https://api.jive.sh",
    sub: "repo:jive-sh/docs:environment:Production",
    iat: now, nbf: now, exp: now + 300,
    repository_id: "990001",
    repository_owner_id: String(JIVE_SH.id),
    repository: "jive-sh/docs",
    workflow_ref: "jive-sh/docs/.github/workflows/pipeline.yml@refs/heads/main",
    job_workflow_ref: "jive-sh/jive/.github/workflows/reusable-pipeline.yml@refs/heads/main",
    event_name: "push",
    ref: "refs/heads/main",
    ref_protected: "false",
    runner_environment: "github-hosted",
    environment: "Production",
    ...claims,
  };
  const signingInput = `${encode({ alg: "RS256", typ: "JWT", kid: "test-key" })}.${encode(payload)}`;
  const signature = new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", signingKey, new TextEncoder().encode(signingInput)));
  return `${signingInput}.${Buffer.from(signature).toString("base64url")}`;
}

async function callAction(path: string, args: Record<string, unknown>, bearer?: string): Promise<any> {
  const response = await fetch(`${convexUrl}/api/action`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(bearer === undefined ? {} : { authorization: `Bearer ${bearer}` }) },
    body: JSON.stringify({ path, args, format: "json" }),
  });
  return await response.json();
}

/** The session token of jive-sh/docs' deploy job, or of the job whose claims differ by `claims`. */
async function signedIn(claims: Record<string, unknown> = {}): Promise<string> {
  const body = await callAction("pipelineSessions:signIn", {}, await idToken(claims));
  expect(body).toMatchObject({ status: "success", value: { status: "signedIn" } });
  return body.value.sessionToken;
}

const issue = async (sessionToken: string) => (await callAction("connectorCredentials:issue", { sessionToken, variables: ["GH_PAGES_DEPLOY_TOKEN"] })).value;

beforeAll(async () => {
  const trusted = await generateGithubActionsJwks();
  signingKey = trusted.signingKey;
  fakeGithub = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const conversion = url.pathname.match(/^\/app-manifests\/([^/]+)\/conversions$/);
      if (conversion !== null && request.method === "POST") {
        const owner = conversion[1] === "jive-sh-code" ? JIVE_SH : conversion[1] === "someone-elses-code" ? { id: 1, login: "someone" } : null;
        if (owner === null) return Response.json({ message: "Not Found" }, { status: 404 });
        return Response.json({ id: APP_ID, slug: SLUG, owner, pem: appKey.privateKey, client_id: "Iv1.test", client_secret: "secret", webhook_secret: null }, { status: 201 });
      }
      if (!appJwtValid(request)) {
        github.badJwts += 1;
        return Response.json({ message: "A JSON web token could not be decoded" }, { status: 401 });
      }
      const installation = url.pathname.match(/^\/repos\/([^/]+)\/([^/]+)\/installation$/);
      if (installation !== null) {
        const found = INSTALLED[`${installation[1]}/${installation[2]}`];
        return found === undefined ? Response.json({ message: "Not Found" }, { status: 404 }) : Response.json({ id: found.installationId, account: found.account });
      }
      if (url.pathname === "/app/installations") return Response.json([{ id: 1, account: JIVE_SH }, { id: 2, account: OPEN_EMPIRES }]);
      const tokens = url.pathname.match(/^\/app\/installations\/(\d+)\/access_tokens$/);
      if (tokens !== null && request.method === "POST") {
        const body = await request.json() as any;
        github.tokenRequests.push({ installationId: Number(tokens[1]), body });
        return Response.json({ token: `ghs_test_${tokens[1]}_${body.repositories.join("_")}`, expires_at: "2026-11-29T23:00:00Z", permissions: body.permissions }, { status: 201 });
      }
      return Response.json({ message: "Not Found" }, { status: 404 });
    },
  });
  await initLocalDeployment({ GITHUB_ACTIONS_JWKS: trusted.jwks, WEBSITE_DOMAIN: "jive.sh", CONNECTION_KEY: TEST_CONNECTION_KEY, GITHUB_API_URL: `http://127.0.0.1:${fakeGithub.port}` });
  devServer = await startDevServer();
  convexUrl = devServer.url;
  siteUrl = localSiteUrl();
  // The shared local deployment may hold an app stored by an earlier run, under that run's key: start without one.
  mkdirSync(SCRATCH, { recursive: true });
  writeFileSync(resolve(SCRATCH, "empty.jsonl"), "");
  await convex(["import", "--table", "githubApps", "--replace", "--yes", resolve(SCRATCH, "empty.jsonl")]);
  // jive-sh is bound to its GitHub organization, so jive-sh/docs joins it on its first sign-in.
  await convex(["run", "deploys:afterDeploy", JSON.stringify({ sourceCommitSha: "a1b2c3d", environment: "latest" })]);
}, TIMEOUT);

afterAll(async () => {
  await devServer?.stop();
  fakeGithub?.stop(true);
  rmSync(SCRATCH, { recursive: true, force: true });
}, TIMEOUT);

describe("creating Jive's GitHub App", () => {
  test("before it exists, a token is refused, naming where the app is created", async () => {
    const answer = await issue(await signedIn());
    expect(answer).toEqual({ issued: {}, refused: [{ variable: "GH_PAGES_DEPLOY_TOKEN", reason: "Jive has no GitHub App yet; it is created at /github-app on Jive's server" }] });
  }, TIMEOUT);

  test("GET /github-app posts the manifest to GitHub's new-app page for the jive-sh organization", async () => {
    const response = await fetch(`${siteUrl}/github-app`);
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain('action="https://github.com/organizations/jive-sh/settings/apps/new"');
    const manifest = JSON.parse(html.match(/name="manifest" value="([^"]*)"/)![1]!.replaceAll("&quot;", '"').replaceAll("&#39;", "'").replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&"));
    expect(manifest.redirect_url).toBe(`${siteUrl}/github-app/created`);
    expect(manifest.default_permissions).toEqual({ contents: "write", pages: "read", checks: "read", actions: "read" });
  }, TIMEOUT);

  test("a code for an app another GitHub account owns is refused and stores nothing", async () => {
    const response = await fetch(`${siteUrl}/github-app/created?code=someone-elses-code`);
    expect(response.status).toBe(409);
    expect(await response.text()).toContain("belongs to someone, not jive-sh");
    expect(JSON.parse(await convex(["run", "--inline-query", `return await ctx.db.query("githubApps").collect()`]))).toEqual([]);
  }, TIMEOUT);

  test("the code for jive-sh's app stores it once, its key sealed, and the page links the install", async () => {
    const response = await fetch(`${siteUrl}/github-app/created?code=jive-sh-code`);
    expect(response.status).toBe(200);
    expect(await response.text()).toContain(`https://github.com/apps/${SLUG}/installations/new`);
    const stored = JSON.parse(await convex(["run", "--inline-query", `return await ctx.db.query("githubApps").collect()`]));
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ appId: APP_ID, slug: SLUG, owner: { id: String(JIVE_SH.id), login: "jive-sh" }, keyVersion: 1 });
    expect(JSON.stringify(stored)).not.toContain("PRIVATE KEY");
    const again = await fetch(`${siteUrl}/github-app/created?code=jive-sh-code`);
    expect(again.status).toBe(409);
    expect(await again.text()).toContain("never replaced");
  }, TIMEOUT);

  test("once it exists, GET /github-app lists where it is installed", async () => {
    const html = await (await fetch(`${siteUrl}/github-app`)).text();
    expect(html).toContain("Installed on: <strong>jive-sh</strong>, <strong>open-empires</strong>.");
    expect(github.badJwts).toBe(0);
  }, TIMEOUT);
});

describe("GH_PAGES_DEPLOY_TOKEN for the shared pipeline's deploy job", () => {
  test("jive-sh/docs' deploy job on main gets a token for jive-sh/docs alone, with contents write and pages read", async () => {
    github.tokenRequests.length = 0;
    const answer = await issue(await signedIn());
    expect(answer).toEqual({ issued: { GH_PAGES_DEPLOY_TOKEN: "ghs_test_1_docs" }, refused: [] });
    expect(github.tokenRequests).toEqual([{ installationId: 1, body: { repositories: ["docs"], permissions: { contents: "write", pages: "read" } } }]);
  }, TIMEOUT);

  test("another jive-sh repository's deploy job gets a token for its own repository only, never jive-sh/docs", async () => {
    github.tokenRequests.length = 0;
    const answer = await issue(await signedIn({
      repository_id: "990002", repository: "jive-sh/other", sub: "repo:jive-sh/other:environment:Production",
      workflow_ref: "jive-sh/other/.github/workflows/pipeline.yml@refs/heads/main",
    }));
    expect(answer.issued).toEqual({ GH_PAGES_DEPLOY_TOKEN: "ghs_test_1_other" });
    expect(github.tokenRequests.map(({ body }) => body.repositories)).toEqual([["other"]]);
  }, TIMEOUT);

  test("a fork's pull request can't sign in, and a job on another branch or running its own workflow gets no token", async () => {
    const fork = await callAction("pipelineSessions:signIn", {}, await idToken({ event_name: "pull_request", ref: "refs/pull/7/merge" }));
    expect(fork.value).toEqual({ status: "refused", reason: "a pull_request run may not sign in; only push and workflow_dispatch may" });
    github.tokenRequests.length = 0;
    for (const { claims, reason } of [
      { claims: { ref: "refs/heads/feature" }, reason: "only a job on the default branch" },
      { claims: { job_workflow_ref: "jive-sh/docs/.github/workflows/pipeline.yml@refs/heads/main" }, reason: "only a job of Jive's shared pipeline" },
    ]) {
      const answer = await issue(await signedIn(claims));
      expect(answer.issued).toEqual({});
      expect(answer.refused[0].reason).toStartWith("Jive refuses github's credential: ");
      expect(answer.refused[0].reason).toContain(reason);
    }
    expect(github.tokenRequests).toEqual([]);
  }, TIMEOUT);

  test("a repository the app is not installed on is refused, naming the install link", async () => {
    const answer = await issue(await signedIn({
      repository_id: "990003", repository: "jive-sh/not-installed", sub: "repo:jive-sh/not-installed:environment:Production",
      workflow_ref: "jive-sh/not-installed/.github/workflows/pipeline.yml@refs/heads/main",
    }));
    expect(answer.refused[0].reason).toBe(`Jive's GitHub App ${SLUG} is not installed with access to jive-sh/not-installed; install it at https://github.com/apps/${SLUG}/installations/new`);
  }, TIMEOUT);
});

describe("a read token for a worker's account", () => {
  test("an account GITHUB_READERS doesn't name gets no token, and nothing is minted", async () => {
    const person = await registerAccount(new ConvexHttpClient(convexUrl), await createSoftwarePasskey("jive.sh"));
    github.tokenRequests.length = 0;
    const answer = await callAction("githubTokens:forReading", { sessionToken: person.sessionToken, repository: "open-empires/aoe2-in-browser" });
    expect(answer.value).toEqual({ status: "refused", reason: `the account ${person.username} may not read the checks of open-empires's repositories through Jive` });
    expect(github.tokenRequests).toEqual([]);
  }, TIMEOUT);

  test("a pipeline's session, or no session, is not signed in", async () => {
    for (const sessionToken of [await signedIn(), "jive_nothing"]) {
      const answer = await callAction("githubTokens:forReading", { sessionToken, repository: "open-empires/aoe2-in-browser" });
      expect(answer.value).toEqual({ status: "refused", reason: "The session token opens no live session. Sign in again." });
    }
  }, TIMEOUT);
});
