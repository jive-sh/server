import { v } from "convex/values";
import { components, internal } from "./_generated/api";
import { internalAction, internalQuery } from "./_generated/server";
import { CONVEX_MANAGEMENT_API_URL } from "./model/convexManagementApi";
import { REGISTRATIONS } from "./model/registrations";

/**
 * Temporary, removed in the next release: whether production holds a sign that the holes 0.22.2 and 0.22.3 closed were
 * used. It only reads, reads no credential, and answers counts and yes or no: this repository's deploy logs are public,
 * so nothing it answers names a person, an account, a project, an organization or a key. A part it can't read answers -1.
 */

/** From 0.19.0's push, the first version with `organizations:create`, to 0.22.3's deploy. */
const EXPOSED = { from: Date.UTC(2026, 10, 29, 21, 28), to: Date.UTC(2026, 10, 30, 0, 4) };
const exposed = (at: number) => at >= EXPOSED.from && at < EXPOSED.to;
const UNREADABLE = -1;
/** This server's own project, and the project each registration's server is in. */
const OWN_PROJECT = "jive-server";
const registeredNames = REGISTRATIONS.map(({ organizationName }) => organizationName);

async function read(path: string): Promise<any> {
  const response = await fetch(`${process.env.CONVEX_MANAGEMENT_API_URL ?? CONVEX_MANAGEMENT_API_URL}${path}`, {
    headers: { authorization: `Bearer ${(process.env.CONVEX_TEAM_ACCESS_TOKEN ?? "").trim()}` },
  });
  if (!response.ok) throw new Error("unreadable");
  return await response.json();
}

async function allProjects(team: number): Promise<Array<{ id: number; slug: string; createTime: number }>> {
  const projects: Array<{ id: number; slug: string; createTime: number }> = [];
  let cursor = "";
  while (true) {
    const page = await read(`/teams/${team}/projects?limit=100${cursor}`);
    projects.push(...page.items);
    if (page.pagination.hasMore === false) return projects;
    if (typeof page.pagination.nextCursor !== "string") throw new Error("unreadable");
    cursor = `&cursor=${encodeURIComponent(page.pagination.nextCursor)}`;
  }
}

export const verdicts = internalAction({
  args: {},
  returns: v.record(v.string(), v.number()),
  handler: async (ctx): Promise<Record<string, number>> => {
    const team = Number(process.env.CONVEX_TEAM_ID);
    const { organizations, accountId } = await ctx.runQuery(internal.evidence.rows, {});
    const answer: Record<string, number> = {
      organizations_total: organizations.length,
      organizations_not_registered: organizations.filter(({ name }) => !registeredNames.includes(name)).length,
      organizations_recorded_in_another_team: organizations.filter(({ server }) => server !== null && server.team !== null && server.team !== team).length,
      organizations_self_hosted: organizations.filter(({ server }) => server !== null && server.team === null).length,
      organizations_at_this_servers_own_address: UNREADABLE,
      organizations_named_this_servers_project: organizations.filter(({ name }) => name === OWN_PROJECT).length,
      organizations_created_while_exposed_other_than_registered: organizations.filter(({ name, createdAt }) => exposed(createdAt) && !registeredNames.includes(name)).length,
      registered_organizations_created_while_exposed: organizations.filter(({ name, createdAt }) => exposed(createdAt) && registeredNames.includes(name)).length,
      convexDeployments_rows: UNREADABLE,
      organizations_at_a_project_not_their_own: UNREADABLE,
      projects_total: UNREADABLE,
      projects_created_while_exposed: UNREADABLE,
      projects_created_while_exposed_other_than_registered: UNREADABLE,
      jive_sh_project_created_while_exposed: UNREADABLE,
      open_empires_project_created_while_exposed: UNREADABLE,
      projects_with_no_registration_nor_this_server: UNREADABLE,
      deploy_keys_created_while_exposed: UNREADABLE,
      deploy_keys_created_while_exposed_jive_did_not_name: UNREADABLE,
      deploy_keys_named_by_create_on_an_unregistered_project: UNREADABLE,
      deploy_keys_named_by_create_ever_used: UNREADABLE,
      audit_projects_created_while_exposed: UNREADABLE,
      audit_deploy_keys_created_while_exposed: UNREADABLE,
      organizations_with_a_passkey: UNREADABLE,
      passkeys_created_by_another_account: UNREADABLE,
      passkeys_with_no_recorded_creator: UNREADABLE,
      organizations_other_than_jive_sh_with_an_npm_token: UNREADABLE,
    };
    try {
      answer.convexDeployments_rows = await ctx.runQuery(internal.evidence.convexDeploymentsRows, {});
    } catch { /* Left as UNREADABLE: an error's text is never printed. */ }
    try {
      const creators = await Promise.all(organizations.map(async ({ id, name }) => ({
        name,
        ...await ctx.runQuery(components.accountKeys.npmConnection.passkeyCreator, { organizationId: id }),
        ...await ctx.runQuery(components.accountKeys.npmConnection.status, { organizationId: id }),
      })));
      answer.organizations_with_a_passkey = creators.filter(({ exists }) => exists).length;
      answer.passkeys_created_by_another_account = creators.filter(({ exists, createdByAccountId }) => exists && createdByAccountId !== null && createdByAccountId !== accountId).length;
      answer.passkeys_with_no_recorded_creator = creators.filter(({ exists, createdByAccountId }) => exists && createdByAccountId === null).length;
      answer.organizations_other_than_jive_sh_with_an_npm_token = creators.filter(({ name, hasToken }) => name !== "jive-sh" && hasToken).length;
    } catch { /* Left as UNREADABLE: an error's text is never printed. */ }
    try {
      const projects = await allProjects(team);
      const known = [OWN_PROJECT, ...registeredNames];
      answer.projects_total = projects.length;
      answer.projects_created_while_exposed = projects.filter(({ createTime }) => exposed(createTime)).length;
      answer.projects_created_while_exposed_other_than_registered = projects.filter(({ slug, createTime }) => exposed(createTime) && !registeredNames.includes(slug)).length;
      for (const { slug, key } of [{ slug: "jive-sh", key: "jive_sh_project_created_while_exposed" }, { slug: "open-empires", key: "open_empires_project_created_while_exposed" }]) {
        const project = projects.find((candidate) => candidate.slug === slug);
        if (project !== undefined) answer[key] = exposed(project.createTime) ? 1 : 0;
      }
      answer.projects_with_no_registration_nor_this_server = projects.filter(({ slug }) => !known.includes(slug)).length;
      let created = 0, unnamed = 0, strange = 0, used = 0;
      const urls = new Map<string, string>();
      for (const project of projects) {
        for (const deployment of await read(`/projects/${project.id}/list_deployments`)) {
          if (deployment.kind !== "cloud") continue;
          urls.set(deployment.deploymentUrl, project.slug);
          for (const key of await read(`/deployments/${deployment.name}/list_deploy_keys`)) {
            const byCreate = String(key.name).startsWith("jive-organization-");
            if (exposed(key.creationTime)) created += 1;
            if (exposed(key.creationTime) && !String(key.name).startsWith("jive-")) unnamed += 1;
            if (byCreate && !registeredNames.includes(project.slug)) strange += 1;
            if (byCreate && typeof key.lastUsedTime === "number") used += 1;
          }
        }
      }
      answer.deploy_keys_created_while_exposed = created;
      answer.deploy_keys_created_while_exposed_jive_did_not_name = unnamed;
      answer.deploy_keys_named_by_create_on_an_unregistered_project = strange;
      answer.deploy_keys_named_by_create_ever_used = used;
      // By project: a row holds Convex's own address, where this deployment's CONVEX_CLOUD_URL is its custom domain.
      answer.organizations_at_this_servers_own_address = organizations.filter(({ server }) => server !== null && urls.get(server.url) === OWN_PROJECT).length;
      answer.organizations_at_a_project_not_their_own = organizations.filter(({ name, server }) => server !== null && server.team === team && urls.get(server.url) !== name).length;
    } catch { /* As above. */ }
    try {
      // The audit log also shows what has been deleted since.
      for (const { action, key } of [{ action: "project:create", key: "audit_projects_created_while_exposed" }, { action: "deployment:token:create", key: "audit_deploy_keys_created_while_exposed" }]) {
        let count = 0;
        let cursor = "";
        while (true) {
          const page = await read(`/teams/${team}/list_audit_log_events?from=${EXPOSED.from}&to=${EXPOSED.to}&limit=100${cursor}`);
          count += page.items.filter((event: { action: string }) => event.action === action).length;
          if (page.pagination.hasMore === false) break;
          if (typeof page.pagination.nextCursor !== "string") throw new Error("unreadable");
          cursor = `&cursor=${encodeURIComponent(page.pagination.nextCursor)}`;
        }
        answer[key] = count;
      }
    } catch { /* As above. */ }
    return answer;
  },
});

export const rows = internalQuery({
  args: {},
  returns: v.object({
    organizations: v.array(v.object({ id: v.string(), name: v.string(), createdAt: v.number(), server: v.union(v.null(), v.object({ url: v.string(), team: v.union(v.null(), v.number()) })) })),
    accountId: v.union(v.null(), v.string()),
  }),
  handler: async (ctx) => ({
    organizations: (await ctx.db.query("organizations").collect()).map(({ _id, name, _creationTime, convexServer }) => ({
      id: _id as string, name, createdAt: _creationTime,
      server: convexServer === undefined ? null : { url: convexServer.url, team: convexServer.hosting === "managed" ? convexServer.team : null },
    })),
    accountId: (await ctx.db.query("accounts").withIndex("by_username", (q) => q.eq("username", "fir-brick-lens")).first())?._id ?? null,
  }),
});

/** How many rows the table 0.19.0 removed from the schema still holds. */
export const convexDeploymentsRows = internalQuery({
  args: {},
  returns: v.number(),
  handler: async (ctx) => (await ctx.db.query("convexDeployments" as never).collect()).length,
});
