import { afterEach, beforeEach, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { queryGeneric } from "convex/server";
import { ConvexError } from "convex/values";
import { api, internal } from "../convex/_generated/api";
import accountKeysSchema from "../convex/components/accountKeys/schema";
import { sha256Hex, toBase64Url } from "../convex/model/tokens";
import { workerRequestMessage } from "../convex/model/workerGrants";
import schema from "../convex/schema";
import { workerSigningFixture } from "./worker-signing-fixture";
import { Array as Arr, Option } from "effect";
import type { Row } from "./support/calls";

/** What makes a token refused although it is already signed: its caller, their role or the key changed meanwhile. */

const SEALING_KEY = new Uint8Array(32).fill(9);
const variables = ["CONNECTION_KEY"];
const before = Object.fromEntries(Object.entries(process.env).filter(([name]) => variables.includes(name)));
beforeEach(() => {
  process.env["CONNECTION_KEY"] = `1:${btoa(String.fromCharCode(...SEALING_KEY))}`;
});
afterEach(() => {
  Reflect.deleteProperty(crypto.subtle, "sign");
  for (const name of variables) delete process.env[name];
  Object.assign(process.env, before);
});

/** Runs a change after the next caller was checked and before their token is signed. */
function whileSigning(change: () => Promise<unknown>) {
  const { sign } = crypto.subtle;
  Object.defineProperty(crypto.subtle, "sign", {
    configurable: true,
    value: async (...given: Parameters<typeof sign>) => {
      Reflect.deleteProperty(crypto.subtle, "sign");
      await change();
      return await sign.apply(crypto.subtle, given);
    },
  });
}

const sessionToken = "session";
const SERVER = "https://jive-sh.convex.cloud";
type Active = "same" | "replaced" | "sealed again";
const changedKey = <Key extends { readonly keyId: string; readonly sealed: string }>(key: Key, active: Active): Key =>
  active === "same" ? key : active === "replaced" ? { ...key, keyId: "another" } : { ...key, sealed: "another" };

/** `active` is what the key component answers for the signing key once a token has been signed with it. */
async function setUp({ active, workerOrganization }: { readonly active: Active; readonly workerOrganization: string }) {
  const workerKey = await workerSigningFixture(workerOrganization, { version: 1, key: SEALING_KEY });
  let workerKeyReads = 0;
  const t = convexTest(schema, {
    "../convex/_generated/api.js": () => import("../convex/_generated/api.js"),
    "../convex/organizations.ts": () => import("../convex/organizations"),
  });
  t.registerComponent("accountKeys", accountKeysSchema, {
    "../convex/components/accountKeys/_generated/api.ts": () => import("../convex/components/accountKeys/_generated/api"),
    "../convex/components/accountKeys/accessTokenSigningKey.ts": async () => ({
      ...(await import("../convex/components/accountKeys/accessTokenSigningKey")),
      active: queryGeneric({
        args: {},
        handler: async (ctx) => {
          const maybeKey = Arr.head(await ctx.db.query("accessTokenSigningKeys").withIndex("by_creation_time").take(256));
          if (Option.isNone(maybeKey)) return;
          const { keyId, keyVersion, sealed, publicKey } = maybeKey.value;
          return changedKey({ keyId: String(keyId), keyVersion, sealed: String(sealed), publicKey }, active);
        },
      }),
    }),
    "../convex/components/accountKeys/workerSigningKeys.ts": () =>
      Promise.resolve({
        active: queryGeneric({
          handler: () => {
            workerKeyReads += 1;
            return workerKeyReads === 1 ? workerKey : changedKey(workerKey, active);
          },
        }),
      }),
  });
  const now = Date.now();
  const tokenHash = await sha256Hex(sessionToken);
  const machine = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const publicKey = toBase64Url(new Uint8Array(await crypto.subtle.exportKey("raw", machine.publicKey)));
  const ids = await t.run(async ({ db }) => {
    const account = await db.insert("accounts", { username: "owner", webAuthnUserId: "owner", createdAt: now });
    const other = await db.insert("accounts", { username: "other", webAuthnUserId: "other", createdAt: now });
    const organization = await db.insert("organizations", {
      name: "jive-sh",
      membershipsInitialized: true,
      convexServer: { hosting: "managed", url: SERVER, team: 1 },
    });
    const membership = await db.insert("organizationMemberships", { organizationId: organization, accountId: account, role: "owner" });
    await db.insert("organizationMemberships", { organizationId: organization, accountId: other, role: "owner" });
    const computerOf = (accountId: typeof account) => db.insert("linkedDevices", { accountId, kind: "computer", publicKey, trusted: false, firstSeenAt: now });
    const device = await computerOf(account);
    const session = await db.insert("sessions", {
      accountId: account,
      deviceId: device,
      tokenHash,
      origin: "browser",
      createdAt: now,
      expiresAt: now + 60_000,
    });
    return { account, other, organization, membership, session, twin: await computerOf(account), others: await computerOf(other) };
  });
  const setServer = (server: Pick<Row<"organizations">, "convexServer">) => t.run(({ db }) => db.patch(ids.organization, server));
  const workerToken = async () => {
    const signedAt = Date.now();
    const message = new TextEncoder().encode(workerRequestMessage({ organization: "jive-sh", purpose: "work", signedAt, sessionHash: tokenHash }));
    const signature = toBase64Url(new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, machine.privateKey, message)));
    return { organization: "jive-sh" as const, purpose: "work" as const, sessionToken, signedAt, signature };
  };
  return { t, setServer, workerToken, workerKey, ...ids };
}

async function refusal(call: Promise<unknown>): Promise<unknown> {
  const answer = await call.catch((cause: unknown) => cause);
  if (!(answer instanceof ConvexError)) throw new Error(`the call wasn't refused: ${String(answer)}`);
  return answer.data;
}

test("a worker token is refused when its caller or the key changed while it was signed", async () => {
  const unchanged = await setUp({ active: "same", workerOrganization: "jive-sh" });
  expect(await unchanged.t.action(api.organizations.workerToken, await unchanged.workerToken())).toMatchObject({ deployment: SERVER });
  for (const active of ["replaced", "sealed again"] as const) {
    const { t, workerToken } = await setUp({ active, workerOrganization: "jive-sh" });
    expect(await refusal(t.action(api.organizations.workerToken, await workerToken())), active).toBe("Worker grant is unavailable.");
  }
  for (const caller of ["another device", "another account"]) {
    const { t, workerToken, session, other, twin, others } = await setUp({ active: "same", workerOrganization: "jive-sh" });
    const asked = await workerToken();
    whileSigning(() => t.run(({ db }) => db.patch(session, caller === "another device" ? { deviceId: twin } : { accountId: other, deviceId: others })));
    expect(await refusal(t.action(api.organizations.workerToken, asked)), caller).toBe("Worker grant is unavailable.");
  }
});

test("an organization's token is refused when the role or the key changed while it was signed", async () => {
  const token = { sessionToken, organization: "jive-sh" };
  const unchanged = await setUp({ active: "same", workerOrganization: "jive-sh" });
  expect(await unchanged.t.action(api.organizations.accessToken, token)).toHaveProperty("token");
  const unavailable = "This organization's server can't be reached with Jive yet.";
  for (const active of ["replaced", "sealed again"] as const) {
    const { t } = await setUp({ active, workerOrganization: "jive-sh" });
    expect(await refusal(t.action(api.organizations.accessToken, token)), active).toBe(unavailable);
  }
  const demoted = await setUp({ active: "same", workerOrganization: "jive-sh" });
  whileSigning(() => demoted.t.run(({ db }) => db.patch(demoted.membership, { role: "member" })));
  expect(await refusal(demoted.t.action(api.organizations.accessToken, token))).toBe(unavailable);
});

test("a computer's own token names only a managed server at Convex's cloud address", async () => {
  const { t, setServer } = await setUp({ active: "same", workerOrganization: "jive-sh" });
  const token = () => t.action(api.organizations.accessToken, { sessionToken, organization: "jive-sh", deviceBound: true });
  expect(await token()).toMatchObject({ workerDeployment: SERVER });
  for (const url of ["https://elsewhere.example", "http://jive-sh.convex.cloud", `${SERVER}/path`]) {
    await setServer({ convexServer: { hosting: "managed", url, team: 1 } });
    expect(await refusal(token()), url).toBe("This organization has no managed worker deployment.");
  }
  await setServer({ convexServer: { hosting: "selfHosted", url: SERVER } });
  expect(await refusal(token())).toBe("This organization has no managed worker deployment.");
});

test("worker keys are published only for a managed server, and only under the organization's own name", async () => {
  const own = await setUp({ active: "same", workerOrganization: "jive-sh" });
  expect(await own.t.query(internal.organizations.workerPublicKeys, {})).toEqual([own.workerKey.publicKey]);
  await own.setServer({ convexServer: { hosting: "selfHosted", url: SERVER } });
  expect(await own.t.query(internal.organizations.workerPublicKeys, {})).toEqual([]);
  const anothers = await setUp({ active: "same", workerOrganization: "another" });
  expect(await anothers.t.query(internal.organizations.workerPublicKeys, {})).toEqual([]);
});
