import { afterEach, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { ConvexError } from "convex/values";
import { api, internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { NOT_THE_OWNER } from "../convex/model/organizationOwner";
import { utcMonth } from "../convex/model/organizationSnapshot";
import { NOT_SIGNED_IN } from "../convex/model/sessions";
import { sha256Hex } from "../convex/model/tokens";
import schema from "../convex/schema";
import { Option } from "effect";
import type { Row } from "./support/calls";

/** Whose an organization's name, server, repositories and readings are, when somebody else asks or something changed meanwhile. */

const realFetch = globalThis.fetch;
const variables = ["CONVEX_TEAM_ID", "CONVEX_TEAM_ACCESS_TOKEN", "CONVEX_MANAGEMENT_API_URL", "ORGANIZATION_BOOTSTRAP_COMPUTE"];
const before = Object.fromEntries(Object.entries(process.env).filter(([name]) => variables.includes(name)));
afterEach(() => {
  globalThis.fetch = realFetch;
  for (const name of variables) delete process.env[name];
  Object.assign(process.env, before);
});
const answerWith = (answer: (url: URL) => Promise<Response> | Response) => {
  globalThis.fetch = Object.assign((input: string | URL | Request) => Promise.resolve(answer(new URL(new Request(input).url))), {
    preconnect: realFetch.preconnect,
  });
};
const actForTeam = () => {
  Object.assign(process.env, { CONVEX_TEAM_ID: "7", CONVEX_TEAM_ACCESS_TOKEN: "team-token", CONVEX_MANAGEMENT_API_URL: "https://management.example" });
};

const URL_OF_SERVER = "https://acme.convex.cloud";
const managed = (url = URL_OF_SERVER, team = 7) => ({ hosting: "managed" as const, url, team });

function setUp() {
  const t = convexTest(schema, {
    "../convex/_generated/api.js": () => import("../convex/_generated/api.js"),
    "../convex/organizations.ts": () => import("../convex/organizations"),
    "../convex/organizationBootstraps.ts": () => import("../convex/organizationBootstraps"),
    "../convex/organizationCreations.ts": () => import("../convex/organizationCreations"),
    "../convex/organizationSnapshots.ts": () => import("../convex/organizationSnapshots"),
    "../convex/seed.ts": () => import("../convex/seed"),
  });
  /** An account that is signed in with its own name as the session token. */
  const account = async <Field extends keyof Row<"accounts">>(name: string, fields: Pick<Row<"accounts">, Field>) => {
    const tokenHash = await sha256Hex(name);
    return await t.run(async ({ db }) => {
      const accountId = await db.insert("accounts", { username: name, webAuthnUserId: name, createdAt: 1, ...fields });
      await db.insert("sessions", { accountId, tokenHash, origin: "browser", createdAt: 1, expiresAt: Date.now() + 60_000 });
      return accountId;
    });
  };
  const organization = (fields: Row<"organizations">, members: Readonly<Record<string, Id<"accounts">>> = {}) =>
    t.run(async ({ db }) => {
      const organizationId = await db.insert("organizations", { membershipsInitialized: true, ...fields });
      for (const [role, accountId] of Object.entries(members))
        await db.insert("organizationMemberships", { organizationId, accountId, role: role === "owner" ? "owner" : "member" });
      return organizationId;
    });
  const reservation = (accountId: Id<"accounts">) =>
    t.run(({ db }) => db.insert("organizationCreations", { name: "acme", accountId, projectRequested: false, deploymentRequested: false }));
  return { t, account, organization, reservation };
}

async function refusal(call: Promise<unknown>): Promise<unknown> {
  const answer = await call.catch((cause: unknown) => cause);
  if (!(answer instanceof ConvexError)) throw new Error(`the call wasn't refused: ${String(answer)}`);
  return answer.data;
}

test("a name is reserved by a signed-in account, for itself alone", async () => {
  const { t, account, reservation } = setUp();
  const first = await account("first", { platformRole: "admin" });
  const second = await account("second", { platformRole: "admin" });
  const reserve = (sessionToken: string) => t.mutation(internal.organizationCreations.reserve, { sessionToken, name: "acme" });
  expect(await refusal(reserve("nobody"))).toBe(NOT_SIGNED_IN);
  const id = await reservation(first);
  expect(await refusal(reserve("second"))).toBe("This account may not create this organization.");
  expect(await reserve("first")).toMatchObject({ status: "pending", id });
  const claim = (sessionToken: string) => t.mutation(internal.organizationCreations.claim, { id, sessionToken, step: "project" });
  for (const sessionToken of ["nobody", "second"]) expect(await refusal(claim(sessionToken))).toBe(NOT_SIGNED_IN);
  const insert = () => t.mutation(internal.organizations.insert, { name: "acme", convexServer: managed(), createdByAccountId: second, sessionToken: "second" });
  expect(await refusal(insert())).toBe("The organization name is reserved for managed creation.");
  expect(await claim("first")).toBe(true);
  expect(await claim("first")).toBe(false);
});

test("a project is claimed only while its account may create a managed organization, and recorded only under its name", async () => {
  const { t, account, reservation } = setUp();
  const accountId = await account("person", {});
  const id = await reservation(accountId);
  const claim = () => t.mutation(internal.organizationCreations.claim, { id, sessionToken: "person", step: "project" });
  expect(await refusal(claim())).toBe(NOT_SIGNED_IN);
  await t.run(({ db }) => db.patch(accountId, { platformRole: "admin" }));
  expect(await claim()).toBe(true);
  const record = (slug: string) => t.mutation(internal.organizationCreations.recordProject, { id, project: { id: 1, slug, team: 7 } });
  await expect(record("another")).rejects.toThrow("The project does not belong to this reservation.");
  await record("acme");
});

test("no organization takes this server's own project, a registered name or a name another account created", async () => {
  const { t, account, organization, reservation } = setUp();
  const admin = await account("admin", { platformRole: "admin" });
  const other = await account("other", {});
  actForTeam();
  answerWith(({ pathname }) => (pathname === "/token_details" ? Response.json({ type: "teamToken", teamId: 7 }) : new Response("", { status: 500 })));
  expect(await refusal(t.action(internal.organizationCreations.managed, { sessionToken: "admin", name: "jive-server" }))).toBe(
    "This is not an organization deployment target.",
  );
  const create = t.action(api.organizations.create, {
    sessionToken: "other",
    name: "jive-sh",
    convexServer: { hosting: "selfHosted", url: "https://own.example", adminKey: "key" },
  });
  expect(await refusal(create)).toBe("An organization named jive-sh already exists.");
  await reservation(admin);
  await organization({ name: "acme", createdByAccountId: other, convexServer: managed() }, { owner: admin });
  expect(
    await refusal(t.mutation(internal.organizations.insert, { name: "acme", convexServer: managed(), createdByAccountId: admin, sessionToken: "admin" })),
  ).toBe("An organization named acme already exists.");
  expect((await t.run(({ db }) => db.query("organizations").withIndex("by_creation_time").take(256))).map(({ name }) => name)).toEqual(["acme"]);
});

test("only an owner removes an organization, and a registered one asks for no resources", async () => {
  const { t, account, organization } = setUp();
  const owner = await account("owner", {});
  const member = await account("member", {});
  await organization({ name: "acme", convexServer: { hosting: "selfHosted", url: "https://own.example" } }, { owner, member });
  expect(await refusal(t.mutation(api.organizations.remove, { sessionToken: "member", name: "acme" }))).toBe(NOT_THE_OWNER);
  for (const name of ["jive-sh", "another"]) await organization({ name, convexServer: managed() }, { owner });
  const required = (name: string) => t.query(api.organizations.requiredResources, { sessionToken: "owner", name });
  expect(await required("jive-sh")).toEqual([]);
  expect((await required("another")).map(({ chosen }) => chosen)).toContain(false);
});

test("a repository and a GitHub account stay with the organization they are registered to", async () => {
  const { t } = setUp();
  const repository = { repositoryId: "1", repositoryOwnerId: "2", owner: "acme", name: "site" };
  const register = (organizationName: string) => t.mutation(internal.seed.organizationWithRepository, { organizationName, repository });
  const registered = await register("acme");
  expect(await register("acme")).toEqual(registered);
  await expect(register("another")).rejects.toThrow("acme/site is already registered to another organization");
  const bind = (organizationName: string) => t.mutation(internal.seed.organization, { organizationName, githubOwner: { id: "2", login: "acme" } });
  expect(await bind("acme")).toBe(registered.organizationId);
  expect(await bind("acme")).toBe(registered.organizationId);
  await expect(bind("another")).rejects.toThrow("the GitHub account acme is already bound to the organization acme");
});

test("a reading is saved only for the server it was read from, for this month, and over an older one", async () => {
  const { t, organization } = setUp();
  const organizationId = await organization({ name: "acme", convexServer: managed() });
  const month = utcMonth(Date.now());
  const publish = (target: { readonly url: string; readonly team: number }, readMonth: number, sampledAt: number) =>
    t.mutation(internal.organizationSnapshots.publish, {
      reading: { kind: "billing", organizationId, target, month: readMonth, sampledAt, value: { status: "unavailable" } },
    });
  const saved = async () =>
    (await t.run(({ db }) => db.query("organizationSnapshots").withIndex("by_creation_time").take(256))).map((row) => Option.fromUndefinedOr(row.billing));
  const target = { url: URL_OF_SERVER, team: 7 };
  for (const another of [
    { ...target, team: 8 },
    { ...target, url: "https://other.convex.cloud" },
  ])
    await publish(another, month, 5);
  await publish(target, utcMonth(month - 1), 5);
  expect(await saved()).toEqual([]);
  await publish(target, month, 5);
  await publish(target, month, 4);
  expect(await saved()).toMatchObject([Option.some({ sampledAt: 5 })]);
  await publish(target, month, 6);
  expect(await saved()).toMatchObject([Option.some({ sampledAt: 6 })]);
});

test("a template goes only to the managed server it was queued for, unchanged and over https", async () => {
  const { t, organization } = setUp();
  actForTeam();
  process.env["ORGANIZATION_BOOTSTRAP_COMPUTE"] = JSON.stringify({
    organization: "compute",
    connection: "connection",
    holder: "holder",
    pool: "pool",
    image: `image@sha256:${"a".repeat(64)}`,
    abstractVersion: "0.24.0",
  });
  const outcomeOf = async <Field extends keyof Row<"organizations">>(
    name: string,
    input: { readonly url: string; readonly queuedFor: string; readonly meanwhile: Pick<Row<"organizations">, Field> },
  ): Promise<unknown> => {
    const organizationId = await organization({ name, convexServer: managed(input.url), templateBootstrap: { status: "queued", url: input.queuedFor } });
    const asked: string[] = [];
    answerWith(async (url) => {
      asked.push(url.origin);
      if (url.origin === new URL(input.url).origin) {
        await t.run(({ db }) => db.patch(organizationId, input.meanwhile));
        return Response.json({ moduleHashes: [] });
      }
      if (url.pathname.endsWith("/create_deploy_key")) return Response.json({ deployKey: "deploy-key" });
      if (url.pathname.endsWith("/projects/jive-server")) return Response.json({ id: 1, slug: "jive-server" });
      if (url.pathname.endsWith(`/projects/${name}`)) return Response.json({ id: 2, slug: name });
      const own = url.pathname.startsWith("/projects/1/");
      return Response.json([
        { name: own ? "own-1" : "acme-1", deploymentUrl: own ? "https://own.convex.cloud" : input.url, deploymentType: "prod", kind: "cloud" },
      ]);
    });
    await t.action(internal.organizationBootstraps.run, { organizationId });
    const outcomes = (await t.run(({ db }) => db.query("organizations").withIndex("by_creation_time").take(256)))
      .filter(({ _id }) => _id === organizationId)
      .flatMap((row) => Option.toArray(Option.fromUndefinedOr(row.templateBootstrap)));
    return { outcomes, reached: asked.includes(new URL(input.url).origin) };
  };
  const changed = [{ status: "refused", reason: "targetChanged" }];
  expect(await outcomeOf("queued-for-another", { url: URL_OF_SERVER, queuedFor: "https://other.convex.cloud", meanwhile: {} })).toEqual({
    outcomes: changed,
    reached: false,
  });
  expect(
    await outcomeOf("changed-meanwhile", { url: URL_OF_SERVER, queuedFor: URL_OF_SERVER, meanwhile: { convexServer: managed("https://other.convex.cloud") } }),
  ).toEqual({ outcomes: changed, reached: true });
  expect(await outcomeOf("not-https", { url: "http://acme.example", queuedFor: "http://acme.example", meanwhile: {} })).toEqual({
    outcomes: [{ status: "refused", reason: "targetVerificationFailed" }],
    reached: false,
  });
});
