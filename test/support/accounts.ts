import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import type { ConvexHttpClient } from "convex/browser";
import { api } from "../../convex/_generated/api";
import { sha256Hex } from "../../convex/model/tokens";
import { SERVER_DIR, convex } from "./localBackend";
import type { SoftwarePasskey } from "./softwareAuthenticator";

/** Creates an account with `passkey` the way the jive.sh page does, and returns its first session. */
export async function registerAccount(client: ConvexHttpClient, passkey: SoftwarePasskey, request?: { requestId: string; loginUrl: string }) {
  const { options } = await client.action(api.auth.registrationOptions, {});
  const response = await passkey.register(options);
  return await client.action(api.auth.register, { challenge: options.challenge, response, ...(request === undefined ? {} : directApproval(request)) });
}

/** The requester shares the link secret only through its own login URL. */
export function directApproval(request: { requestId: string; loginUrl: string }) {
  const approvalLinkSecret = new URL(request.loginUrl).searchParams.get("approval");
  if (approvalLinkSecret === null) throw new Error("Request URL is missing its approval proof");
  return { signInRequestId: request.requestId, approvalLinkSecret };
}

export async function enableSessionAdmin(client: ConvexHttpClient, passkey: SoftwarePasskey, input: {
  sessionToken: string;
  expoPushToken?: string;
  origin?: string;
}) {
  const { sessionToken, expoPushToken } = input;
  const { options } = await client.action(api.linkedDevices.sessionAdminChallenge, { sessionToken });
  return await client.action(api.linkedDevices.turnOnSessionAdmin, {
    sessionToken, expoPushToken, challenge: options.challenge, response: await passkey.signIn(options, input.origin),
  });
}

/** An organization the account with this handle owns, and one code repository of it, imported on the local deployment. */
export async function organizationOwnedBy(username: string, input: {
  readonly organizationName: string;
  readonly repository: { readonly repositoryId: string; readonly repositoryOwnerId: string; readonly owner: string; readonly name: string };
}): Promise<{ readonly organizationId: string }> {
  await sessionOfAccountNamed(username);
  const directory = resolve(SERVER_DIR, ".test-home", `organization-${crypto.randomUUID()}`);
  mkdirSync(directory, { recursive: true });
  const importRow = async (table: string, row: unknown) => {
    const file = resolve(directory, `${table}.jsonl`);
    writeFileSync(file, `${JSON.stringify(row)}\n`);
    await convex(["import", "--table", table, "--append", "--yes", file]);
  };
  const idOf = async (query: string) => JSON.parse(await convex(["run", "--inline-query", `return (await ${query})._id`])) as string;
  try {
    const ownerAccountId = await idOf(`ctx.db.query("accounts").withIndex("by_username", (q) => q.eq("username", "${username}")).first()`);
    await importRow("organizations", { name: input.organizationName, seeded: true, ownerAccountId });
    const organizationId = await idOf(`ctx.db.query("organizations").withIndex("by_name", (q) => q.eq("name", "${input.organizationName}")).first()`);
    await importRow("codeRepositories", { organizationId, ...input.repository });
    await convex(["run", "organizations:initializeMemberships", "{}"]);
    return { organizationId };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

/** The handle of the account `sessionOfPlatformAdmin` imports; a fixture name, which grants nothing. */
export const PLATFORM_ADMIN_FIXTURE = "platform-admin";

/** A live session of the account holding the `admin` platform role on the local deployment (`model/platformRole.ts`). */
export const sessionOfPlatformAdmin = (): Promise<string> => sessionOfAccountNamed(PLATFORM_ADMIN_FIXTURE, { platformRole: "admin" });

/** A live session of the account with this handle on the local deployment, imported there (with the account, when it has none). */
export async function sessionOfAccountNamed(username: string, role: { readonly platformRole?: "admin" } = {}): Promise<string> {
  const directory = resolve(SERVER_DIR, ".test-home", `session-${crypto.randomUUID()}`);
  mkdirSync(directory, { recursive: true });
  const importRow = async (table: string, row: unknown) => {
    const file = resolve(directory, `${table}.jsonl`);
    writeFileSync(file, `${JSON.stringify(row)}\n`);
    await convex(["import", "--table", table, "--append", "--yes", file]);
  };
  const find = async () => {
    const printed = (await convex(["run", "--inline-query", `return (await ctx.db.query("accounts").withIndex("by_username", (q) => q.eq("username", "${username}")).first())?._id ?? null`])).trim();
    return printed === "" || printed === "null" ? undefined : JSON.parse(printed) as string;
  };
  try {
    if (await find() === undefined) await importRow("accounts", { username, webAuthnUserId: `${username}-test`, createdAt: Date.now(), ...role });
    const sessionToken = `jive_${username}-${crypto.randomUUID()}`;
    await importRow("sessions", { accountId: await find(), tokenHash: await sha256Hex(sessionToken), origin: "browser", createdAt: Date.now(), expiresAt: Date.now() + 60 * 60 * 1000 });
    return sessionToken;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
