import { expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { api } from "../convex/_generated/api";
import { sha256Hex } from "../convex/model/tokens";
import schema from "../convex/schema";

const modules = {
  "../convex/_generated/api.js": () => import("../convex/_generated/api.js"),
  "../convex/organizations.ts": () => import("../convex/organizations"),
};

const site = { id: "team/site", owner: "Team", name: "Site", immutableId: "101", ownerImmutableId: "51" };
const docs = { ...site, id: "team/docs", name: "docs", immutableId: "102" };
const unknown = { ...site, id: "team/other", name: "other", immutableId: "103" };

async function fixture() {
  const t = convexTest(schema, modules);
  const sessionToken = crypto.randomUUID();
  const ids = await t.run(async ({ db }) => {
    const createdAt = Date.now();
    const accountId = await db.insert("accounts", { username: "alice", webAuthnUserId: "alice", createdAt });
    const session = await db.insert("sessions", {
      accountId, createdAt, origin: "browser", tokenHash: await sha256Hex(sessionToken), expiresAt: createdAt + 60_000,
    });
    const studio = await db.insert("organizations", { name: "studio", ownerAccountId: accountId });
    const acme = await db.insert("organizations", { name: "acme" });
    const other = await db.insert("organizations", { name: "other", ownerAccountId: accountId });
    const membership = await db.insert("organizationMemberships", { organizationId: studio, accountId, role: "member" });
    await db.insert("organizationMemberships", { organizationId: acme, accountId, role: "owner" });
    const siteRow = await db.insert("codeRepositories", {
      organizationId: studio, owner: "team", name: "SITE", repositoryId: site.immutableId, repositoryOwnerId: site.ownerImmutableId,
    });
    await db.insert("codeRepositories", {
      organizationId: acme, owner: docs.owner, name: docs.name, repositoryId: docs.immutableId, repositoryOwnerId: docs.ownerImmutableId,
    });
    await db.insert("codeRepositories", {
      organizationId: other, owner: unknown.owner, name: unknown.name, repositoryId: unknown.immutableId, repositoryOwnerId: unknown.ownerImmutableId,
    });
    return { accountId, session, membership, siteRow, studio, acme };
  });
  const lookup = (repositories: Array<typeof site>) => t.query(api.organizations.registeredRepositoryOwners, { sessionToken, repositories });
  return { t, lookup, sessionToken, ...ids };
}

test("the inventory matches both membership roles, excludes legacy owners and deduplicates observations", async () => {
  const { t, lookup, session, sessionToken } = await fixture();
  const snapshot = () => t.run(async ({ db }) => ({
    session: await db.get(session), registrations: await db.query("codeRepositories").collect(),
    required: await db.query("organizationRequiredResources").collect(),
  }));
  const before = await snapshot();
  expect(await lookup([site, docs, unknown, { ...site, owner: "team", name: "SITE" }])).toEqual([
    { name: "acme", codeRepositories: [{ owner: "Team", name: "docs" }] },
    { name: "studio", codeRepositories: [{ owner: "team", name: "SITE" }] },
  ]);
  expect(await lookup([])).toEqual([]);
  expect(await snapshot()).toEqual(before);
  expect(await t.query(api.organizations.list, { sessionToken })).toEqual([
    { name: "acme", codeRepositories: [{ owner: "Team", name: "docs" }] },
    { name: "studio", codeRepositories: [{ owner: "team", name: "SITE" }] },
  ]);
});

test("a GitHub account binding alone, a transferred repository, a reused name and a rename are not matches", async () => {
  const { t, acme, lookup } = await fixture();
  await t.run(({ db }) => db.patch(acme, { githubOwner: { id: site.ownerImmutableId, login: "Team" } }));
  expect(await lookup([unknown])).toEqual([]);
  expect(await lookup([{ ...site, ownerImmutableId: "52" }])).toEqual([]);
  expect(await lookup([{ ...site, immutableId: "999" }])).toEqual([]);
  expect(await lookup([{ ...site, id: "team/moved", name: "moved" }])).toEqual([]);
  expect(await lookup([site])).toEqual([{ name: "studio", codeRepositories: [{ owner: "team", name: "SITE" }] }]);
});

test("when two registrations still have the same name, only the observed pair of GitHub IDs matches", async () => {
  const { t, acme, lookup } = await fixture();
  await t.run(({ db }) => db.insert("codeRepositories", {
    organizationId: acme, owner: site.owner, name: site.name, repositoryId: "201", repositoryOwnerId: "61",
  }));
  expect(await lookup([site])).toEqual([{ name: "studio", codeRepositories: [{ owner: "team", name: "SITE" }] }]);
  expect(await lookup([{ ...site, immutableId: "201", ownerImmutableId: "61" }])).toEqual([
    { name: "acme", codeRepositories: [{ owner: site.owner, name: site.name }] },
  ]);
  expect(await lookup([{ ...site, immutableId: "201" }])).toEqual([]);
});

test("two different host identities cannot collapse to one prompt row", async () => {
  const { lookup } = await fixture();
  await expect(lookup([site, { ...site, immutableId: "999" }])).rejects.toThrow("conflicting");
  await expect(lookup([site, { ...site, ownerImmutableId: "99" }])).rejects.toThrow("conflicting");
  await expect(lookup([site, { ...site, name: "moved", id: "team/moved" }])).rejects.toThrow("conflicting");
});

test("a malformed identity fails the batch without disclosing input in the error", async () => {
  const { lookup } = await fixture();
  for (const invalid of [{ id: "other/site" }, { immutableId: "" }, { ownerImmutableId: "invalid" }, { owner: "team/extra" }]) {
    await expect(lookup([docs, { ...site, ...invalid }])).rejects.toThrow("Invalid GitHub repository identity");
  }
});

test("membership removal and registration removal take effect on the next read", async () => {
  const { t, lookup, membership, siteRow, studio, accountId } = await fixture();
  expect(await lookup([site])).toHaveLength(1);
  await t.run(({ db }) => db.delete(membership));
  expect(await lookup([site])).toEqual([]);
  await t.run(async ({ db }) => {
    await db.insert("organizationMemberships", { accountId, organizationId: studio, role: "owner" });
    await db.delete(siteRow);
  });
  expect(await lookup([site])).toEqual([]);
});

test("only a live person's account can look up registrations, even for an empty batch", async () => {
  const { t, lookup, session, siteRow, accountId } = await fixture();
  const pipeline = crypto.randomUUID();
  await t.run(async ({ db }) => {
    await db.insert("pipelineSessions", {
      codeRepositoryId: siteRow, tokenHash: await sha256Hex(pipeline), createdAt: Date.now(), expiresAt: Date.now() + 60_000,
      repository: { owner: site.owner, name: site.name }, environment: "latest", workflowFile: "pipeline.yml",
      job: { ref: "refs/heads/main", refProtected: true, eventName: "push", jobWorkflowRef: "pipeline" },
    });
  });
  await expect(t.query(api.organizations.registeredRepositoryOwners, { sessionToken: pipeline, repositories: [site] })).rejects.toThrow("no live session");
  await t.run(({ db }) => db.patch(session, { revokedAt: Date.now() }));
  await expect(lookup([site])).rejects.toThrow("no live session");
  await t.run(({ db }) => db.patch(session, { revokedAt: undefined, expiresAt: 0 }));
  await expect(lookup([])).rejects.toThrow("no live session");
  await t.run(async ({ db }) => {
    await db.patch(session, { expiresAt: Date.now() + 60_000 });
    await db.delete(accountId);
  });
  await expect(lookup([site])).rejects.toThrow("no live session");
});
