import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import type { ConvexHttpClient } from "convex/browser";
import { Option, Schema } from "effect";
import { api } from "../../convex/_generated/api";
import { sha256Hex } from "../../convex/model/tokens";
import { SERVER_DIR, convex } from "./localBackend";
import { firstOf } from "./calls";
import { challengeIn, type SoftwarePasskey } from "./softwareAuthenticator";

/** What approves a program's request from its own login page: `directApproval(request)`. */
export interface DirectApproval {
  readonly signInRequestId: string;
  readonly approvalLinkSecret: string;
}

/** Creates an account with `passkey` the way the jive.sh page does, and returns its first session. */
export async function registerAccount(client: ConvexHttpClient, passkey: SoftwarePasskey, approval: DirectApproval | Record<string, never> = {}) {
  const asked = await client.action(api.auth.registrationOptions, {});
  const response = await passkey.register(asked.options);
  return await client.action(api.auth.register, { challenge: challengeIn(asked.options), response, ...approval });
}

/** The requester shares the link secret only through its own login URL. */
export function directApproval(request: { requestId: string; loginUrl: string }): DirectApproval {
  const maybeSecret = Option.fromNullOr(new URL(request.loginUrl).searchParams.get("approval"));
  return {
    signInRequestId: request.requestId,
    approvalLinkSecret: Option.getOrThrowWith(maybeSecret, () => new Error("Request URL is missing its approval proof")),
  };
}

/** `push` names the phone's push token, for a phone that is to get the account's requests. */
export async function enableSessionAdmin(
  client: ConvexHttpClient,
  passkey: SoftwarePasskey,
  { sessionToken, ...push }: { readonly sessionToken: string } | { readonly sessionToken: string; readonly expoPushToken: string },
) {
  const asked = await client.action(api.linkedDevices.sessionAdminChallenge, { sessionToken });
  await client.action(api.linkedDevices.turnOnSessionAdmin, {
    sessionToken,
    ...push,
    challenge: challengeIn(asked.options),
    response: await passkey.signIn(asked.options),
  });
}

/** A row's id as `convex run` prints it. */
const decodeId = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.String));

/** An organization the account with this handle owns, and one code repository of it, imported on the local deployment. */
export async function organizationOwnedBy(
  username: string,
  input: {
    readonly organizationName: string;
    readonly repository: { readonly repositoryId: string; readonly repositoryOwnerId: string; readonly owner: string; readonly name: string };
  },
): Promise<{ readonly organizationId: string }> {
  await sessionOfAccountNamed(username);
  const directory = resolve(SERVER_DIR, ".test-home", `organization-${crypto.randomUUID()}`);
  mkdirSync(directory, { recursive: true });
  const importRow = async (table: string, row: unknown) => {
    const file = resolve(directory, `${table}.jsonl`);
    writeFileSync(file, `${JSON.stringify(row)}\n`);
    await convex(["import", "--table", table, "--append", "--yes", file]);
  };
  const idOf = async (query: string) => decodeId(await convex(["run", "--inline-query", `return (await ${query})._id`]));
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

const decodeIds = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(Schema.String)));

/** A live session of the account with this handle on the local deployment, imported there (with the account, when it has none). */
export async function sessionOfAccountNamed(username: string, role: { readonly platformRole: "admin" } | Record<string, never> = {}): Promise<string> {
  const directory = resolve(SERVER_DIR, ".test-home", `session-${crypto.randomUUID()}`);
  mkdirSync(directory, { recursive: true });
  const importRow = async (table: string, row: unknown) => {
    const file = resolve(directory, `${table}.jsonl`);
    writeFileSync(file, `${JSON.stringify(row)}\n`);
    await convex(["import", "--table", table, "--append", "--yes", file]);
  };
  const idsOfHandle = async () =>
    decodeIds(
      await convex([
        "run",
        "--inline-query",
        `return (await ctx.db.query("accounts").withIndex("by_username", (q) => q.eq("username", "${username}")).collect()).map(({ _id }) => _id)`,
      ]),
    );
  try {
    if ((await idsOfHandle()).length === 0) await importRow("accounts", { username, webAuthnUserId: `${username}-test`, createdAt: Date.now(), ...role });
    const sessionToken = `jive_${username}-${crypto.randomUUID()}`;
    const accountId = firstOf(await idsOfHandle());
    await importRow("sessions", {
      accountId,
      tokenHash: await sha256Hex(sessionToken),
      origin: "browser",
      createdAt: Date.now(),
      expiresAt: Date.now() + 60 * 60 * 1000,
    });
    return sessionToken;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
