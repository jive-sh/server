import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { ConvexHttpClient } from "convex/browser";
import { api } from "../convex/_generated/api";
import { registerAccount } from "./support/accounts";
import { TEST_CONNECTION_KEY, TIMEOUT, convex, generateGithubActionsJwks, initLocalDeployment, startDevServer, stopDevServers } from "./support/localBackend";
import { createSoftwarePasskey } from "./support/softwareAuthenticator";

/**
 * `organizations:list`, inside Convex's runtime: a new account with no memberships reads no organizations,
 * including organizations with registered repositories. A dead session reads nothing.
 */

let client: ConvexHttpClient;

beforeAll(async () => {
  await initLocalDeployment({ GITHUB_ACTIONS_JWKS: (await generateGithubActionsJwks()).jwks, WEBSITE_DOMAIN: "jive.sh", CONNECTION_KEY: TEST_CONNECTION_KEY });
  client = new ConvexHttpClient((await startDevServer()).url);
}, TIMEOUT);

afterAll(async () => {
  await stopDevServers();
});

describe("the organizations on Jive", () => {
  test(
    "a new account reads no organizations; a dead session is refused",
    async () => {
      // Unique per run, ids included: the local deployment keeps what earlier runs registered.
      const run = crypto.randomUUID().slice(0, 8);
      const organizationName = `jive-test-organizations-${run}`;
      for (const repository of [
        { repositoryId: `${run}-1`, repositoryOwnerId: `${run}-0`, owner: "jive-test-owner", name: "first-repository" },
        { repositoryId: `${run}-2`, repositoryOwnerId: `${run}-0`, owner: "jive-test-owner", name: "second-repository" },
      ]) {
        await convex(["run", "seed:organizationWithRepository", JSON.stringify({ organizationName, repository })]);
      }
      const account = await registerAccount(client, await createSoftwarePasskey("jive.sh"));
      const listed = await client.query(api.organizations.list, { sessionToken: account.sessionToken });
      const names = listed.map(({ name }) => name);
      expect(names).toEqual([...names].sort());
      expect(listed).toEqual([]);
      await expect(client.query(api.organizations.list, { sessionToken: "jive_session_unknown" })).rejects.toThrow(
        "The session token opens no live session. Sign in again.",
      );
    },
    TIMEOUT,
  );
});
