import { expect } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Option, pipe, Record, Stream, String as Str } from "effect";
import { firstOf } from "./calls";

/**
 * This package pushed to an anonymous local Convex backend (no Convex account), for tests that call its functions
 * inside Convex's runtime. Every test file shares the one deployment `.env.local` names.
 */

export const SERVER_DIR = resolve(import.meta.dir, "../..");
/**
 * The environment of every Convex CLI a test starts: this process's without any `CONVEX_*` variable, because a
 * deploy key or deployment named there outranks anonymous mode, and the pipeline's build job holds the production
 * deployment's `CONVEX_DEPLOY_KEY`.
 */
export const LOCAL_ENV = {
  ...Record.filter(Record.map(process.env, String), (_, name) => !name.startsWith("CONVEX_")),
  CONVEX_AGENT_MODE: "anonymous",
};
export const TIMEOUT = 3 * 60 * 1000;
/** The `CONNECTION_KEY` every test file sets on the shared local deployment, so none unseals another's values with a different key. */
export const TEST_CONNECTION_KEY = `1:${btoa(String.fromCharCode(...new Uint8Array(32).fill(9)))}`;

export async function run(command: ReadonlyArray<string>) {
  // Async, never spawnSync: a fake server in the test process must keep answering meanwhile.
  const child = Bun.spawn([...command], { cwd: SERVER_DIR, env: LOCAL_ENV, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { exitCode, stdout, stderr };
}

export async function convex(args: ReadonlyArray<string>) {
  const result = await run(["bunx", "convex", ...args]);
  expect(result.exitCode, `convex ${firstOf(args)}: ${result.stderr}`).toBe(0);
  return result.stdout;
}

/** A variable the Convex CLI wrote into `.env.local`, or "(none)", which no check below accepts. */
const localVariable = (directory: string, name: string): string =>
  pipe(
    Str.match(new RegExp(`^${name}=(.*)$`, "m"))(readFileSync(resolve(directory, ".env.local"), "utf8")),
    Option.flatMapNullishOr((found) => found[1]),
    Option.match({ onNone: () => "(none)", onSome: Str.trim }),
  );

/**
 * The URL of the deployment the Convex CLI acts on here, read from the `.env.local` it selects by when no `CONVEX_*`
 * variable is set. Throws unless that is an anonymous backend on this machine, so a test writes its keys and rows
 * nowhere else.
 */
export function localDeploymentUrl(directory: string = SERVER_DIR): string {
  const deployment = localVariable(directory, "CONVEX_DEPLOYMENT");
  const url = localVariable(directory, "CONVEX_URL");
  if (!deployment.startsWith("anonymous:") || !url.startsWith("http://127.0.0.1:")) {
    throw new Error(`refusing to run against ${deployment} at ${url}: this test only acts on an anonymous local deployment`);
  }
  return url;
}

/** The local deployment's HTTP actions origin (`CONVEX_SITE_URL`), on this machine only, as `localDeploymentUrl` checks. */
export function localSiteUrl(directory: string = SERVER_DIR): string {
  localDeploymentUrl(directory);
  const url = localVariable(directory, "CONVEX_SITE_URL");
  if (!url.startsWith("http://127.0.0.1:")) throw new Error(`refusing HTTP actions at ${url}: not on this machine`);
  return url;
}

/**
 * Creates (or reuses) the anonymous deployment and sets the given environment variables on it. Every test file
 * passes `GITHUB_ACTIONS_JWKS`, because `auth.config.ts` reads it and Convex refuses to push while it is unset, and
 * a file may run first on a fresh deployment.
 */
export async function initLocalDeployment(environmentVariables: Readonly<Record<string, string>> & { readonly GITHUB_ACTIONS_JWKS: string }): Promise<void> {
  await convex(["init"]);
  localDeploymentUrl();
  for (const [name, value] of Object.entries(environmentVariables)) await convex(["env", "set", name, value]);
}

/** A data URI JWKS of one fresh RS256 key, for `GITHUB_ACTIONS_JWKS`; returns the private key to sign tokens with. */
export async function generateGithubActionsJwks(): Promise<{ readonly jwks: string; readonly signingKey: CryptoKey }> {
  const pair = await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  );
  const publicJwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
  const jwks = JSON.stringify({ keys: [{ ...publicJwk, kid: "test-key", alg: "RS256", use: "sig" }] });
  return { jwks: `data:text/plain;charset=utf-8;base64,${Buffer.from(jwks).toString("base64")}`, signingKey: pair.privateKey };
}

export interface DevServer {
  readonly url: string;
  stop(): Promise<void>;
}

const started: DevServer[] = [];

/** Stops every server this test file started, none when none got ready. */
export async function stopDevServers(): Promise<void> {
  for (const server of started.splice(0)) await server.stop();
}

/** `convex dev` pushes the Convex project in `directory` and keeps its local backend up for HTTP calls until `stop`. */
export async function startDevServer(directory: string = SERVER_DIR): Promise<DevServer> {
  const devServer = Bun.spawn(["bunx", "convex", "dev", "--tail-logs", "disable", "--typecheck", "disable"], {
    cwd: directory,
    env: LOCAL_ENV,
    stdout: "ignore",
    stderr: "pipe",
  });
  let printed = "";
  const ready = new Promise<void>((resolveReady, reject) => {
    // Read to its end, so a full pipe never blocks convex dev.
    const read = async () => {
      for await (const text of Stream.toAsyncIterable(Stream.decodeText(Stream.fromReadableStream({ evaluate: () => devServer.stderr, onError: String })))) {
        printed += text;
        if (/Convex functions ready/.test(printed)) resolveReady();
      }
      reject(new Error(`convex dev stopped before the functions were ready:\n${printed}`));
    };
    read().catch(reject);
  });
  const stop = async () => {
    devServer.kill("SIGINT");
    const hasExited = await Promise.race([devServer.exited.then(() => true), Bun.sleep(20_000).then(() => false)]);
    if (!hasExited) devServer.kill("SIGKILL");
  };
  try {
    await Promise.race([
      ready,
      Bun.sleep(TIMEOUT - 30_000).then(() => {
        throw new Error(`convex dev did not get ready:\n${printed}`);
      }),
    ]);
  } catch (cause) {
    // A backend left running would hold its port and fail every later test file too.
    await stop();
    throw cause;
  }
  const server = { url: localDeploymentUrl(directory), stop };
  started.push(server);
  return server;
}
