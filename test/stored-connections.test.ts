import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { convexTest, type TestConvex } from "convex-test";
import type { FunctionReference } from "convex/server";
import { Array as Arr, Option, Record, Schema, Struct } from "effect";
import { api, internal } from "../convex/_generated/api";
import { connectorIdentity } from "../convex/model/connectorIdentity";
import { sha256Hex } from "../convex/model/tokens";
import schema from "../convex/schema";
import cloudflareSchema from "../node_modules/jive-connector-cloudflare/dist/component/schema";
import convexSchema from "../node_modules/jive-connector-convex/dist/component/schema";
import digitalOceanSchema from "../node_modules/jive-connector-digitalocean/dist/component/schema";
import githubSchema from "../node_modules/jive-connector-github/dist/component/schema";
import jiraSchema from "../node_modules/jive-connector-jira/dist/component/schema";
import npmSchema from "../node_modules/jive-connector-npm/dist/component/schema";
import { answerRequests, componentFunction, firstOf, insertInto, rememberVariables, rowWriter } from "./support/calls";
import { TEST_CONNECTION_KEY } from "./support/localBackend";

/**
 * Connections that earlier versions of this server stored, on the connectors installed now. An organization connects an
 * account once, and each release is pushed over the rows, so a release that can't read one signs that organization out.
 *
 * support/stored-connections.json holds rows that server 0.69.7 wrote on a local Convex backend, signed in through fakes and
 * sealed under `TEST_CONNECTION_KEY`, with the text each one opens to. `current` is a row as 0.69.7 stores it. `older` has no
 * resource types, as rows from before those were recorded, and its text has the fields of its connector's older versions.
 */
const StoredConnection = Schema.Struct({
  mount: Schema.Literals(["backendHostConvex", "computeDigitalOcean", "domainHostCloudflare", "gitHostGithub", "packageRegistryNpm", "taskBoardJira"]),
  kind: Schema.Literals(["current", "older"]),
  row: Schema.Record(Schema.String, Schema.Unknown),
  opened: Schema.Record(Schema.String, Schema.Unknown),
});
const Stored = Schema.Struct({
  connections: Schema.Array(StoredConnection),
  consent: Schema.Struct({
    requestId: Schema.String,
    authorizationUrl: Schema.String,
    verifier: Schema.String,
    sealedAuthorization: Schema.Struct({ sealed: Schema.String, keyVersion: Schema.Number }),
    sealedVerifier: Schema.Struct({ sealed: Schema.String, keyVersion: Schema.Number }),
  }),
});
const STORED = Schema.decodeUnknownSync(Schema.fromJsonString(Stored))(readFileSync(resolve(import.meta.dir, "support/stored-connections.json"), "utf8"));
type StoredConnection = typeof StoredConnection.Type;
type Mount = StoredConnection["mount"];

interface Reading {
  readonly schema: Parameters<TestConvex<typeof schema>["registerComponent"]>[1];
  /** The function that reads the resource, by its module and name, and what it is given. */
  readonly module: string;
  readonly name: string;
  readonly args: Readonly<Record<string, unknown>>;
  readonly grant: { readonly resourceType: string; readonly permission: string };
  /** The fields of the opened text that hold the token calls are made with, and the one that renews it; none for a sign-in that isn't renewed. */
  readonly token: string;
  readonly maybeRenewal: Option.Option<string>;
}
const READINGS: Readonly<Record<Mount, Reading>> = {
  backendHostConvex: {
    schema: convexSchema,
    module: "servers",
    name: "get",
    args: { id: "acme" },
    grant: { resourceType: "server", permission: "deploy" },
    token: "teamToken",
    maybeRenewal: Option.none(),
  },
  computeDigitalOcean: {
    schema: digitalOceanSchema,
    module: "filesystems",
    name: "list",
    args: { parent: { pool: "decomp" } },
    grant: { resourceType: "filesystem", permission: "administer" },
    token: "accessToken",
    maybeRenewal: Option.some("refreshToken"),
  },
  domainHostCloudflare: {
    schema: cloudflareSchema,
    module: "zones",
    name: "get",
    args: { id: "example.com" },
    grant: { resourceType: "zone", permission: "read" },
    token: "accessToken",
    maybeRenewal: Option.some("refreshToken"),
  },
  gitHostGithub: {
    schema: githubSchema,
    module: "repositories",
    name: "get",
    args: { id: "acme/site" },
    grant: { resourceType: "repository", permission: "read" },
    token: "accessToken",
    maybeRenewal: Option.some("refreshToken"),
  },
  packageRegistryNpm: {
    schema: npmSchema,
    module: "packages",
    name: "list",
    args: { parent: { scope: "@acme" } },
    grant: { resourceType: "package", permission: "publish" },
    token: "token",
    maybeRenewal: Option.none(),
  },
  taskBoardJira: {
    schema: jiraSchema,
    module: "boards",
    name: "get",
    args: { id: "abc" },
    grant: { resourceType: "board", permission: "read" },
    token: "accessToken",
    maybeRenewal: Option.some("refreshToken"),
  },
};

const HOLDER = "account:reader";
const HOUR = 60 * 60 * 1000;
type Call = FunctionReference<"action", "internal", Readonly<Record<string, unknown>>, { readonly status: string }>;
type Allow = FunctionReference<"mutation", "internal", Readonly<Record<string, unknown>>>;
type List = FunctionReference<"query", "internal", { organization: string }, ReadonlyArray<{ readonly connection: string }>>;

const restoreVariables = rememberVariables(["CONNECTION_KEY"]);
let restoreFetch = () => {};
afterEach(() => {
  restoreFetch();
  restoreVariables();
});

/** Stands for every system: answers nothing useful, and keeps what it was sent. */
function record() {
  const sent: Array<{ readonly maybeAuthorization: Option.Option<string>; readonly body: string }> = [];
  restoreFetch = answerRequests(async (request) => {
    sent.push({ maybeAuthorization: Option.fromNullOr(request.headers.get("authorization")), body: await request.text() });
    return new Response("unavailable", { status: 500 });
  });
  return sent;
}

const packageOf = (mount: Mount) => `jive-connector-${connectorIdentity[mount].system}`;
const componentOf = (mount: Mount) => {
  const names = ["_generated/api", "connection", READINGS[mount].module, ...(mount === "packageRegistryNpm" ? ["resource"] : [])];
  return {
    ...Object.fromEntries(names.map((name) => [`../component/${name}.ts`, () => import(`../node_modules/${packageOf(mount)}/dist/component/${name}`)])),
    "../component/fixture.ts": rowWriter,
  };
};

/** The stored connection in a new deployment, ending when `ends` says, with a holder that may read. */
async function stored({ mount, row }: StoredConnection, ends: number) {
  process.env["CONNECTION_KEY"] = TEST_CONNECTION_KEY;
  const t = convexTest(schema, { "../convex/_generated/api.js": () => import("../convex/_generated/api.js") });
  t.registerComponent(mount, READINGS[mount].schema, componentOf(mount));
  // Only a sign-in that has an end is given another: the rest of the row is as it was stored.
  const lasting = typeof row["expiresAt"] === "number" ? { ...row, expiresAt: ends } : row;
  const connection = await t.mutation(insertInto(mount), { table: "connections", row: lasting });
  const isShared = row["shared"] === true;
  const organization = isShared ? "organization-served" : String(row["organization"]);
  if (isShared)
    await t.mutation(insertInto(mount), {
      table: "connectionUses",
      row: { connection, organization, system: connectorIdentity[mount].system, reach: ["acme"] },
    });
  const { grant, module, name, args } = READINGS[mount];
  const allow: Allow = componentFunction(mount, "connection", "allow");
  await t.mutation(allow, { connection, organization, holder: HOLDER, grants: [{ ...grant, instance: "*" }] });
  const read: Call = componentFunction(mount, module, name);
  const list: List = componentFunction(mount, "connection", "forOrganization");
  return {
    connection,
    list: () => t.query(list, { organization }),
    readAs: (caller: { readonly holder: string; readonly organization: string }) => t.action(read, { ...args, connection, caller }),
    reader: { holder: HOLDER, organization },
  };
}

describe.each(STORED.connections.map((one) => ({ ...one, title: `${connectorIdentity[one.mount].name}, ${one.kind}` })))("$title", (one) => {
  const { token, maybeRenewal } = READINGS[one.mount];
  const field = (name: string) => String(Option.getOrThrow(Record.get(one.opened, name)));

  test("is listed as connected, and is read with the very token it was sealed with", async () => {
    const { connection, list, readAs, reader } = await stored(one, Date.now() + HOUR);
    const sent = record();
    expect((await list()).map(Struct.pick(["connection"]))).toEqual([{ connection }]);
    await readAs(reader);
    expect(firstOf(sent).maybeAuthorization).toEqual(Option.some(`Bearer ${field(token)}`));
  });

  test("is still refused to a holder with no grant and to another organization, and nothing is sent", async () => {
    const { readAs, reader } = await stored(one, Date.now() + HOUR);
    const sent = record();
    expect(await readAs({ ...reader, holder: "account:nobody" })).toMatchObject({ status: "refused" });
    expect(await readAs({ ...reader, organization: "organization-foreign" })).toMatchObject({ status: "refused" });
    expect(sent).toEqual([]);
  });

  if (Option.isSome(maybeRenewal)) {
    test("is renewed with its own refresh token once it is due", async () => {
      const { readAs, reader } = await stored(one, Date.now());
      const sent = record();
      expect(await readAs(reader)).toMatchObject({ status: "refused" });
      expect(sent).toHaveLength(1);
      expect(firstOf(sent).body).toContain(field(maybeRenewal.value));
    });
  }
});

test("every connector this server mounts has a stored connection here", () => {
  for (const kind of ["current", "older"]) {
    expect(
      STORED.connections
        .filter((one) => one.kind === kind)
        .map(({ mount }) => mount)
        .sort(),
    ).toEqual(Struct.keys(connectorIdentity).sort());
  }
});

test("a consent page opened before the release is shown again, and its callback spends the verifier sealed with it", async () => {
  process.env["CONNECTION_KEY"] = TEST_CONNECTION_KEY;
  const t = convexTest(schema, {
    "../convex/_generated/api.js": () => import("../convex/_generated/api.js"),
    "../convex/connections.ts": () => import("../convex/connections"),
    "../convex/connectorSignIns.ts": () => import("../convex/connectorSignIns"),
  });
  t.registerComponent("computeDigitalOcean", digitalOceanSchema, componentOf("computeDigitalOcean"));
  const { requestId, authorizationUrl, verifier, sealedAuthorization, sealedVerifier } = STORED.consent;
  const [state, sessionToken] = ["s".repeat(43), "consent-owner"];
  const [stateHash, tokenHash] = [await sha256Hex(state), await sha256Hex(sessionToken)];
  await t.run(async ({ db }) => {
    const now = Date.now();
    const owner = await db.insert("accounts", { username: "owner", webAuthnUserId: "owner", createdAt: now });
    const session = await db.insert("sessions", { accountId: owner, tokenHash, origin: "browser", createdAt: now, expiresAt: now + HOUR });
    const organization = await db.insert("organizations", { name: "acme", seeded: true });
    const other = await db.insert("organizations", { name: "elsewhere", seeded: true });
    for (const organizationId of [organization, other]) await db.insert("organizationMemberships", { organizationId, accountId: owner, role: "owner" });
    await db.insert("connectorOAuthRequests", {
      requestId,
      stateHash,
      owner,
      session,
      organization,
      system: "digitalocean",
      expiresAt: now + HOUR,
      authorization: sealedAuthorization,
      redirectUri: "https://jive-test.convex.site/connectors/oauth/callback",
      inputs: { region: "atl1" },
      state: { status: "waiting", verifier: sealedVerifier },
    });
  });
  const pollFor = (organizationName: string) => t.action(api.connections.poll, { sessionToken, organizationName, system: "digitalocean", requestId });
  expect(await pollFor("acme")).toMatchObject({ status: "waiting", step: { kind: "oauth-pkce", authorizationUrl } });
  // The same person's other organization is shown nothing of it.
  expect(await pollFor("elsewhere")).toMatchObject({ status: "refused" });

  const sent = record();
  expect(await t.action(internal.connectorSignIns.receiveOAuth, { state, code: "consent-code" })).toBe(false);
  const exchanged = new URLSearchParams(Option.match(Arr.head(sent), { onNone: () => "", onSome: ({ body }) => body }));
  expect(exchanged.getAll("code_verifier")).toEqual([verifier]);
  expect(exchanged.getAll("code")).toEqual(["consent-code"]);
});
