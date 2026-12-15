import { expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { Effect, pipe } from "effect";
import { internal } from "../convex/_generated/api";
import { GitSetup, gitSetupDirectory, gitSetupMatches, recheckGitSetupMatch, type GitSetupSource } from "../convex/model/gitSetup";
import { sha256Hex } from "../convex/model/tokens";
import schema from "../convex/schema";

const site = { host: "github.com", id: "team/site" };
const pin = { immutableId: "101", ownerImmutableId: "51" };
const managed = { hosting: "managed" as const, team: 7, url: "https://studio.convex.cloud" };
const unavailable = "Git repository ownership could not be confirmed.";
type Request = Parameters<GitSetupSource["ownership"]>[0];
const scope = ({ target, member, accountId }: Request) => ({ ...target, organizationId: member.organizationId, accountId });
const owned = (request: Request) => ({ ...scope(request), ...pin, status: "owned", connections: ["git:one"] });
const noMatch = (request: Request) => ({ ...scope(request), status: "noMatch" });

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
  const run = <A>(operation: Effect.Effect<A, string, GitSetup>, ownership: GitSetupSource["ownership"]) =>
    Effect.runPromise(pipe(operation, Effect.mapError((message) => new Error(message)), Effect.provideService(GitSetup, {
      directory: () => Effect.tryPromise(() => t.run(({ db }) => gitSetupDirectory({ db, sessionToken }))),
      ownership: (request) => {
        reads.push(request);
        return ownership(request);
      },
    })));
  const snapshot = () => t.run(async ({ db }) => ({
    session: await db.get(ids.session),
    organizations: await db.query("organizations").collect(),
    repositories: await db.query("codeRepositories").collect(),
    required: await db.query("organizationRequiredResources").collect(),
  }));
  return { t, run, snapshot, reads, sessionToken, ...ids };
}

test("all member organizations and eligible connections count before a first deployment, including a nested checkout", async () => {
  const { run, reads, snapshot } = await fixture();
  const before = await snapshot();
  const nested = { ...site, id: "team/nested" };
  const matches = await run(gitSetupMatches([site, { ...site, id: "Team/SITE" }, nested]), (request) => {
    if (request.target.id === nested.id) return Effect.succeed(noMatch(request));
    return Effect.succeed(request.member.role === "member" ? owned(request) :
      { ...owned(request), connections: ["git:one", "git:two", "git:one"] });
  });
  expect(reads.map(({ member, target }) => ({ organization: member.organization, id: target.id }))).toEqual([
    { organization: "studio", id: site.id }, { organization: "team", id: site.id },
    { organization: "studio", id: nested.id }, { organization: "team", id: nested.id },
  ]);
  expect(matches.map(({ member, connectionId, ...repository }) => ({ organization: member.organization, connectionId, ...repository }))).toEqual([
    { ...site, ...pin, organization: "studio", connectionId: "git:one" },
    { ...site, ...pin, organization: "studio", connectionId: "git:two" },
    { ...site, ...pin, organization: "team", connectionId: "git:one" },
  ]);
  expect(await snapshot()).toEqual(before);
});

test("an exclusive deployment registration neither authorizes Git nor blocks other Git owners", async () => {
  const { t, team, run, snapshot, sessionToken } = await fixture();
  await t.run(({ db }) => db.insert("codeRepositories", {
    organizationId: team, owner: "team", name: "site", repositoryId: pin.immutableId, repositoryOwnerId: pin.ownerImmutableId,
  }));
  const before = await snapshot();
  expect(await run(gitSetupMatches([site]), (request) => Effect.succeed(noMatch(request)))).toEqual([]);
  expect(await run(gitSetupMatches([site]), (request) => Effect.succeed(owned(request)))).toHaveLength(2);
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
    { organizationId: "other" }, { accountId: "other" }, { host: "elsewhere.example" }, { id: "team/moved" },
    { immutableId: "102" }, { ownerImmutableId: "52" }, { immutableId: "" }, { ownerImmutableId: "" },
    { connections: [] }, { connections: ["unmounted"] },
  ]) {
    await expect(run(gitSetupMatches([site]), (request) => Effect.succeed(
      request.member.role === "owner" ? owned(request) : { ...owned(request), ...change },
    ))).rejects.toThrow(unavailable);
  }
  await expect(run(gitSetupMatches([site]), () => Effect.fail("private provider diagnostic"))).rejects.toThrow(unavailable);
  await expect(run(gitSetupMatches([site, { ...site, id: "team/moved" }]), (request) =>
    Effect.succeed(owned(request)))).rejects.toThrow(unavailable);
  expect(await run(gitSetupMatches([site, { host: "git.example", id: "team/moved" }]), (request) =>
    Effect.succeed(owned(request)))).toHaveLength(4);
});

test("rechecking uses fresh evidence for the exact tenant, connection and pin without fallback", async () => {
  const { run, reads, t, studio } = await fixture();
  const selected = (await run(gitSetupMatches([site]), (request) => Effect.succeed(owned(request))))[0]!;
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

test("a removal during the provider read invalidates the entire batch", async () => {
  const { run, t, membership } = await fixture();
  await expect(run(gitSetupMatches([site]), (request) => Effect.tryPromise(async () => {
    if (request.member.role === "member") await t.run(({ db }) => db.delete(membership));
    return owned(request);
  }))).rejects.toThrow(unavailable);
  expect(await run(gitSetupMatches([site]), (request) => Effect.succeed(owned(request)))).toHaveLength(1);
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
