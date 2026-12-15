import { expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { Effect, pipe } from "effect";
import { internal } from "../convex/_generated/api";
import {
  GitSetup, gitSetupDirectory, gitSetupMatches, recheckGitSetupMatch, type GitSetupResult, type GitSetupSource,
} from "../convex/model/gitSetup";
import { NOT_A_MEMBER } from "../convex/model/organizationMembership";
import { NOT_SIGNED_IN } from "../convex/model/sessions";
import { sha256Hex } from "../convex/model/tokens";
import schema from "../convex/schema";

const site = { host: "github.com", id: "team/site" };
const pin = { immutableId: "101", ownerImmutableId: "51" };
const managed = { hosting: "managed" as const, team: 7, url: "https://studio.convex.cloud" };
const unavailable = "Git repository ownership could not be confirmed.";
type Request = Parameters<GitSetupSource["ownership"]>[0];
const scope = ({ target, member, accountId }: Request) => ({
  ...target, organizationId: member.organizationId, accountId, complete: true, expiresAt: Date.now() + 60_000,
});
const owned = (request: Request) => ({ ...scope(request), ...pin, status: "owned", connections: ["git:one"] });
const noMatch = (request: Request) => ({ ...scope(request), status: "noMatch" });
const options = (row: GitSetupResult) => row.status === "matched" ? row.matches : [];

async function fixture() {
  const t = convexTest(schema, {
    "../convex/_generated/api.js": () => import("../convex/_generated/api.js"),
    "../convex/organizations.ts": () => import("../convex/organizations"),
  });
  const sessionToken = crypto.randomUUID();
  const ids = await t.run(async ({ db }) => {
    const createdAt = Date.now();
    const accountId = await db.insert("accounts", { username: "alice", webAuthnUserId: "alice", createdAt });
    const session = await db.insert("sessions", {
      accountId, tokenHash: await sha256Hex(sessionToken), createdAt, expiresAt: createdAt + 60_000, origin: "browser",
    });
    const studio = await db.insert("organizations", { name: "studio", convexServer: managed });
    const team = await db.insert("organizations", {
      name: "team", convexServer: { ...managed, url: "https://team.convex.cloud" },
    });
    await db.insert("organizations", { name: "outsider", ownerAccountId: accountId });
    const membership = await db.insert("organizationMemberships", { accountId, organizationId: studio, role: "owner" });
    await db.insert("organizationMemberships", { accountId, organizationId: team, role: "member" });
    return { accountId, session, studio, team, membership };
  });
  const reads: Request[] = [];
  const forSession = (token: string) => <A>(
    operation: Effect.Effect<A, string, GitSetup>, read: (request: Request) => Effect.Effect<unknown, unknown>,
  ) =>
    Effect.runPromise(pipe(operation, Effect.mapError((message) => new Error(message)), Effect.provideService(GitSetup, {
      *directory() {
        return yield* Effect.tryPromise(() => t.run(({ db }) => gitSetupDirectory({ db, sessionToken: token })));
      },
      *ownership(request: Request) {
        reads.push(request);
        return yield* read(request);
      },
    })));
  const snapshot = () => t.run(async ({ db }) => ({
    session: await db.get(ids.session),
    organizations: await db.query("organizations").collect(),
    repositories: await db.query("codeRepositories").collect(),
    required: await db.query("organizationRequiredResources").collect(),
  }));
  return { t, run: forSession(sessionToken), forSession, snapshot, reads, sessionToken, ...ids };
}

test("all member organizations and eligible connections count before a first deployment, including a nested checkout", async () => {
  const { run, reads, snapshot, session, accountId } = await fixture();
  const before = await snapshot();
  const nested = { ...site, id: "team/nested" };
  const results = await run(gitSetupMatches([site, { ...site, id: "Team/SITE" }, nested]), (request) => {
    if (request.target.id === nested.id) return Effect.succeed(noMatch(request));
    return Effect.succeed(request.member.role === "member" ? owned(request) :
      { ...owned(request), connections: ["git:one", "git:two", "git:one"] });
  });
  expect(reads.map(({ member, target }) => ({ organization: member.organization, id: target.id }))).toEqual([
    { organization: "studio", id: site.id }, { organization: "team", id: site.id },
    { organization: "studio", id: nested.id }, { organization: "team", id: nested.id },
  ]);
  expect(results).toHaveLength(2);
  expect(results[0]).toMatchObject({ ...site, status: "matched" });
  expect(results[1]).toEqual({ ...nested, status: "noMatch", accountId });
  const matches = results.flatMap(options);
  expect(matches.every((match) => match.sessionId === session && match.accountId === accountId)).toBe(true);
  expect(matches.map(({ member, connectionId, host, id, immutableId, ownerImmutableId }) => ({
    organization: member.organization, connectionId, host, id, immutableId, ownerImmutableId,
  }))).toEqual([
    { ...site, ...pin, organization: "studio", connectionId: "git:one" },
    { ...site, ...pin, organization: "studio", connectionId: "git:two" },
    { ...site, ...pin, organization: "team", connectionId: "git:one" },
  ]);
  expect(await snapshot()).toEqual(before);
});

test("an exclusive deployment registration neither authorizes Git nor blocks other Git owners", async () => {
  const { t, team, run, snapshot, sessionToken, accountId } = await fixture();
  await t.run(({ db }) => db.insert("codeRepositories", {
    organizationId: team, owner: "team", name: "site", repositoryId: pin.immutableId, repositoryOwnerId: pin.ownerImmutableId,
  }));
  const before = await snapshot();
  expect(await run(gitSetupMatches([site]), (request) => Effect.succeed(noMatch(request))))
    .toEqual([{ ...site, accountId, status: "noMatch" }]);
  expect((await run(gitSetupMatches([site]), (request) => Effect.succeed(owned(request)))).flatMap(options)).toHaveLength(2);
  expect(await t.mutation(internal.organizations.recordRequiredResource, {
    sessionToken, name: "studio", verifiedServer: managed, resource: "infrastructureRepository",
    repository: { id: site.id, owner: "team", name: "site", ...pin },
  })).toMatchObject({ status: "refused", reason: "team/site belongs to another organization." });
  expect(await snapshot()).toEqual(before);
});

test("incomplete, misdirected or conflicting evidence never turns ambiguity into a sole match or a warning", async () => {
  const { run } = await fixture();
  for (const change of [
    { status: "found" }, { status: "refused" }, { status: "noMatch" }, { status: "partial" },
    { complete: false }, { complete: undefined }, { expiresAt: 0 }, { expiresAt: undefined },
    { organizationId: "other" }, { accountId: "other" }, { host: "elsewhere.example" }, { id: "team/moved" },
    { immutableId: "102" }, { ownerImmutableId: "52" }, { immutableId: "" }, { ownerImmutableId: "" },
    { connections: [] }, { connections: ["unmounted"] },
  ]) {
    await expect(run(gitSetupMatches([site]), (request) => Effect.succeed(
      request.member.role === "owner" ? owned(request) : { ...owned(request), ...change },
    ))).rejects.toThrow(unavailable);
  }
  await expect(run(gitSetupMatches([site]), () => Effect.fail("private provider diagnostic"))).rejects.toThrow(unavailable);
  for (const change of [{ complete: false }, { expiresAt: 0 }]) {
    await expect(run(gitSetupMatches([site]), (request) =>
      Effect.succeed({ ...noMatch(request), ...change }))).rejects.toThrow(unavailable);
  }
  await expect(run(gitSetupMatches([site, { ...site, id: "team/moved" }]), (request) =>
    Effect.succeed(owned(request)))).rejects.toThrow(unavailable);
  const separate = await run(gitSetupMatches([site, { host: "git.example", id: "team/moved" }]), (request) =>
    Effect.succeed(owned(request)));
  expect(separate.flatMap(options)).toHaveLength(4);
});

test("rechecking uses fresh evidence for the exact tenant, connection and pin without fallback", async () => {
  const { run, reads, t, studio } = await fixture();
  const selected = (await run(gitSetupMatches([site]), (request) => Effect.succeed(owned(request)))).flatMap(options)[0]!;
  reads.length = 0;
  const recheck = recheckGitSetupMatch(selected);
  expect(await run(recheck, (request) => Effect.succeed(owned(request)))).toEqual(selected);
  await expect(run(recheck, (request) => Effect.succeed(noMatch(request)))).rejects.toThrow(unavailable);
  for (const change of [{ connections: ["git:two"] }, { immutableId: "102" }, { ownerImmutableId: "52" }]) {
    await expect(run(recheck, (request) => Effect.succeed({ ...owned(request), ...change }))).rejects.toThrow(unavailable);
  }
  expect(reads.map(({ member }) => member.organizationId)).toEqual(Array(5).fill(studio));
  await t.run(({ db }) => db.patch(studio, { convexServer: { ...managed, url: "https://new.convex.cloud" } }));
  await expect(run(recheck, (request) => Effect.succeed(owned(request)))).rejects.toThrow(unavailable);
  expect(reads).toHaveLength(5);
});

test("the live membership check needs no repository and conveys no SSH or signing grant", async () => {
  const { t, sessionToken, membership, accountId, studio, session } = await fixture();
  const current = () => t.query(internal.organizations.accessTokenAuthority, { sessionToken, organization: "studio" });
  const expected = { organizationId: studio, account: accountId, sessionExpiresAt: expect.any(Number) };
  expect(await current()).toEqual({ ...expected, role: "owner" });
  await t.run(({ db }) => db.patch(membership, { role: "member" }));
  expect(await current()).toEqual({ ...expected, role: "member" });
  await t.run(({ db }) => db.delete(membership));
  await expect(current()).rejects.toThrow(NOT_A_MEMBER);
  await t.run(({ db }) => db.patch(session, { revokedAt: Date.now() }));
  await expect(current()).rejects.toThrow(NOT_SIGNED_IN);
});

test("a second sign-in for the same account cannot reuse an earlier selection", async () => {
  const { t, run, forSession, reads, accountId, session, sessionToken } = await fixture();
  const selected = (await run(gitSetupMatches([site]), (request) => Effect.succeed(owned(request)))).flatMap(options)[0]!;
  const other = crypto.randomUUID();
  await t.run(async ({ db }) => {
    const createdAt = Date.now();
    await db.insert("sessions", {
      accountId, tokenHash: await sha256Hex(other), createdAt, expiresAt: createdAt + 60_000, origin: "browser",
    });
  });
  reads.length = 0;
  await expect(forSession(other)(recheckGitSetupMatch(selected), (request) =>
    Effect.succeed(owned(request)))).rejects.toThrow(unavailable);
  expect(reads).toHaveLength(0);
  await t.run(({ db }) => db.patch(session, { revokedAt: Date.now() }));
  const current = (token: string) =>
    t.query(internal.organizations.accessTokenAuthority, { sessionToken: token, organization: "studio" });
  await expect(current(sessionToken)).rejects.toThrow(NOT_SIGNED_IN);
  expect((await current(other)).account).toBe(accountId);
});

test("a removal during the provider read invalidates the entire batch", async () => {
  const { run, t, membership } = await fixture();
  await expect(run(gitSetupMatches([site]), (request) => Effect.tryPromise(async () => {
    if (request.member.role === "member") await t.run(({ db }) => db.delete(membership));
    return owned(request);
  }))).rejects.toThrow(unavailable);
  expect((await run(gitSetupMatches([site]), (request) => Effect.succeed(owned(request)))).flatMap(options)).toHaveLength(1);
});

test("a missing or untrusted deployment, a revoked session or a missing account cannot establish absence", async () => {
  const { t, run, reads, studio, session, accountId } = await fixture();
  const lookup = () => run(gitSetupMatches([site]), (request) => Effect.succeed(noMatch(request)));
  await t.run(({ db }) => db.patch(studio, { convexServer: undefined }));
  await expect(lookup()).rejects.toThrow(unavailable);
  await t.run(({ db }) => db.patch(studio, { convexServer: { hosting: "selfHosted", url: managed.url } }));
  await expect(lookup()).rejects.toThrow(unavailable);
  await t.run(async ({ db }) => {
    await db.patch(studio, { convexServer: managed });
    await db.patch(session, { revokedAt: Date.now() });
  });
  await expect(lookup()).rejects.toThrow(unavailable);
  await t.run(async ({ db }) => {
    await db.patch(session, { revokedAt: undefined });
    await db.delete(accountId);
  });
  await expect(lookup()).rejects.toThrow(unavailable);
  expect(reads).toHaveLength(0);
});
