import { resolve } from "node:path";
import { ConvexHttpClient } from "convex/browser";
import { makeFunctionReference } from "convex/server";
import { Data, Effect, Redacted } from "effect";
import type { Secrets } from "./secrets";

/** A Convex deployment and the key that reaches it with admin access. */
export type ConvexTarget =
  | { readonly kind: "cloud"; readonly deployKey: Redacted.Redacted<string> }
  | { readonly kind: "selfHosted"; readonly url: string; readonly adminKey: Redacted.Redacted<string> };

export type ConvexTargetWithUrl = ConvexTarget & { readonly url: string };

export class ConvexCommandFailed extends Data.TaggedError("ConvexCommandFailed")<{ readonly reason: string }> {
  override get message(): string {
    return this.reason;
  }
}

/**
 * The package's own `convex` CLI, run with the target's key and nothing else of the job's environment, so no other
 * `CONVEX_*` variable redirects it. What it prints is the caller's; a failure names the command and what the CLI said,
 * with every secret cut out, never its arguments.
 */
export class ConvexCli {
  constructor(
    private readonly input: {
      readonly secrets: Secrets;
      /** The folder whose `node_modules/.bin/convex` runs: this package. */
      readonly packageDirectory: string;
      readonly base: { readonly PATH: string; readonly HOME: string };
    },
  ) {}

  private command(input: { readonly target: ConvexTarget; readonly args: ReadonlyArray<string>; readonly stdin?: string; readonly describe: string }) {
    const { secrets, packageDirectory, base } = this.input;
    const env: Record<string, string> = input.target.kind === "cloud"
      ? { ...base, CONVEX_DEPLOYMENT: "", CONVEX_DEPLOY_KEY: Redacted.value(input.target.deployKey) }
      : { ...base, CONVEX_DEPLOYMENT: "", CONVEX_SELF_HOSTED_URL: input.target.url, CONVEX_SELF_HOSTED_ADMIN_KEY: Redacted.value(input.target.adminKey) };
    return Effect.tryPromise({
      try: async () => {
        const child = Bun.spawn([resolve(packageDirectory, "node_modules/.bin/convex"), ...input.args], {
          cwd: packageDirectory, env, stdin: input.stdin === undefined ? "ignore" : new Blob([input.stdin]), stdout: "pipe", stderr: "pipe",
        });
        const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
        if (exitCode !== 0) throw new Error(secrets.scrub(stderr.trim().split("\n").slice(-3).join("\n")));
        return stdout;
      },
      catch: (cause) => new ConvexCommandFailed({ reason: `${input.describe} failed: ${cause instanceof Error ? cause.message : "the CLI could not start"}` }),
    });
  }

  /** A deployment variable's value, held as a secret. */
  environmentVariable(input: { readonly target: ConvexTarget; readonly name: string; readonly where: string }) {
    const secrets = this.input.secrets;
    return Effect.flatMap(this.command({ target: input.target, args: ["env", "get", input.name], describe: `reading ${input.name} on ${input.where}` }), (stdout) => {
      const value = stdout.trim();
      return value === "" ? Effect.fail(new ConvexCommandFailed({ reason: `${input.name} is not set on ${input.where}` })) : Effect.succeed(secrets.hold(value));
    });
  }

  /** Every document of a table, of the app or of one of its components, parsed. */
  documents(input: { readonly target: ConvexTarget; readonly component?: string; readonly table: string; readonly where: string }) {
    const component = input.component === undefined ? [] : ["--component", input.component];
    const describe = `reading ${input.component === undefined ? "" : `${input.component}'s `}${input.table} on ${input.where}`;
    return Effect.flatMap(
      this.command({ target: input.target, args: ["data", input.table, ...component, "--format", "jsonLines", "--limit", "10000"], describe }),
      (stdout) => Effect.try({
        try: () => stdout.split("\n").filter((line) => line.trim() !== "").map((line): unknown => JSON.parse(line)),
        catch: () => new ConvexCommandFailed({ reason: `${describe} gave something that isn't JSON lines` }),
      }),
    );
  }

  /** Sends the plaintext credential in the admin client's HTTP request body. */
  sealForImport(input: { readonly target: ConvexTargetWithUrl; readonly mount: string; readonly credential: string; readonly where: string }) {
    return Effect.tryPromise({
      try: () => {
        const { target } = input;
        const client = new ConvexHttpClient(target.url, {
          logger: false,
          fetch: Object.assign(
            (url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => fetch(url, { ...init, redirect: "error" }),
            { preconnect: fetch.preconnect },
          ),
        });
        const key = target.kind === "cloud" ? target.deployKey : target.adminKey;
        (client as unknown as { setAdminAuth(key: string): void }).setAdminAuth(Redacted.value(key));
        return client.action(makeFunctionReference<"action">("connectors:sealForImport"), {
          mount: input.mount, credential: input.credential,
        });
      },
      catch: () => new ConvexCommandFailed({ reason: `running connectors:sealForImport on ${input.where} failed` }),
    });
  }

  /** Runs an app or component function. Arguments are passed on the command line. */
  run(input: { readonly target: ConvexTarget; readonly component?: string; readonly name: string; readonly args: unknown; readonly where: string }) {
    const serialized = JSON.stringify(input.args);
    const component = input.component === undefined ? [] : ["--component", input.component];
    const describe = `running ${input.component === undefined ? "" : `${input.component}'s `}${input.name} on ${input.where}`;
    return Effect.flatMap(
      this.command({ target: input.target, args: ["run", ...component, input.name, serialized], describe }),
      (stdout) => Effect.try({
        try: (): unknown => JSON.parse(stdout.trim() === "" ? "null" : stdout),
        catch: () => new ConvexCommandFailed({ reason: `${describe} answered something that isn't JSON` }),
      }),
    );
  }
}
