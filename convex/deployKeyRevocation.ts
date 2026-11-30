import { v } from "convex/values";
import { components, internal } from "./_generated/api";
import { internalAction, internalQuery } from "./_generated/server";
import { jiveTeam, jiveTeamApi } from "./model/convexServers";
import { deleteDeployKey, listCloudDeployments, listDeployKeys, listProjects } from "./model/convexManagementApi";

/**
 * Temporary, removed once it has run: closes what 0.19.0 to 0.22.2 left. For each managed organization they minted a
 * deploy key with no expiry, named `jive-organization-<name>`, and stored it. This revokes every such key at Convex, on
 * every deployment of every project in Jive's team, reads each deployment's keys again, and only then deletes the stored
 * copies. Running it again finds none.
 *
 * A stored copy is the one sign here that a key was minted, so each must have been matched by exactly one key found and
 * no longer listed. Anything else fails the deploy and keeps every copy, until a person looks.
 *
 * Its answer, and a failure's text, are printed in a public deploy log, so they are counts and the step's name.
 */

/** Only those versions named a key this way, and theirs have no expiry; no other code does. */
const PREFIX = "jive-organization-";

export const revocationCounts = v.object({ deployments: v.number(), found: v.number(), stillListed: v.number(), storedKeysDeleted: v.number() });

const isOne = (key: { readonly name: string; readonly expiresAt?: number | null | undefined }) =>
  key.name.startsWith(PREFIX) && (key.expiresAt === undefined || key.expiresAt === null);

export const run = internalAction({
  args: {},
  returns: revocationCounts,
  handler: async (ctx) => {
    let step = "reading the stored copies";
    let deployments = 0, found = 0, stillListed = 0, storedKeysDeleted = 0, stored = 0;
    const failure = () => new Error(
      `deploy keys earlier versions minted may still be valid, and their stored copies are kept (${step}: deployments ${deployments}, found ${found}, stillListed ${stillListed}, stored ${stored}, storedKeysDeleted ${storedKeysDeleted})`,
    );
    try {
      const copies: Array<{ readonly organizationId: string; readonly name: string }> = [];
      for (const organization of await ctx.runQuery(internal.deployKeyRevocation.managedOrganizations, {})) {
        if (await ctx.runQuery(components.accountKeys.convexServer.isStored, { organizationId: organization.organizationId })) copies.push(organization);
      }
      stored = copies.length;
      step = "listing the projects";
      const api = jiveTeamApi();
      const revoked = new Set<string>();
      for (const project of await listProjects(api, { team: jiveTeam() })) {
        step = "listing the deployments";
        for (const deployment of await listCloudDeployments(api, { projectId: project.id })) {
          deployments += 1;
          step = "listing the keys";
          const keys = (await listDeployKeys(api, { deploymentName: deployment.name })).filter(isOne);
          found += keys.length;
          step = "revoking the keys";
          for (const key of keys) await deleteDeployKey(api, { deploymentName: deployment.name, name: key.name });
          if (keys.length === 0) continue;
          step = "listing the keys again";
          const left = new Set((await listDeployKeys(api, { deploymentName: deployment.name })).filter(isOne).map(({ name }) => name));
          stillListed += left.size;
          for (const { name } of keys) if (!left.has(name)) revoked.add(name);
        }
      }
      step = "checking what Convex still lists";
      if (stillListed > 0) throw failure();
      step = "matching the keys with the stored copies";
      if (found !== stored || copies.some(({ name }) => !revoked.has(`${PREFIX}${name}`))) throw failure();
      step = "deleting the stored copies";
      for (const { organizationId } of copies) {
        if (await ctx.runMutation(components.accountKeys.convexServer.remove, { organizationId })) storedKeysDeleted += 1;
      }
      if (storedKeysDeleted !== stored) throw failure();
      return { deployments, found, stillListed, storedKeysDeleted };
    } catch {
      throw failure();
    }
  },
});

/** Every organization whose server is managed: none of them keeps a stored key. */
export const managedOrganizations = internalQuery({
  args: {},
  returns: v.array(v.object({ organizationId: v.string(), name: v.string() })),
  handler: async (ctx) => (await ctx.db.query("organizations").collect())
    .flatMap(({ _id, name, convexServer }) => convexServer !== undefined && convexServer.hosting === "managed" ? [{ organizationId: _id as string, name }] : []),
});
