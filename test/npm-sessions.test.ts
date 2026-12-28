import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { ConvexHttpClient } from "convex/browser";
import { makeFunctionReference } from "convex/server";
import { api } from "../convex/_generated/api";
import { organizationOwnedBy, registerAccount, sessionOfAccountNamed } from "./support/accounts";
import { TEST_CONNECTION_KEY, TIMEOUT, convex, generateGithubActionsJwks, initLocalDeployment, startDevServer, stopDevServers } from "./support/localBackend";
import { createSoftwarePasskey } from "./support/softwareAuthenticator";
import { refusal } from "./support/calls";

let client: ConvexHttpClient;

beforeAll(async () => {
  await initLocalDeployment({ GITHUB_ACTIONS_JWKS: (await generateGithubActionsJwks()).jwks, WEBSITE_DOMAIN: "jive.sh", CONNECTION_KEY: TEST_CONNECTION_KEY });
  client = new ConvexHttpClient((await startDevServer()).url);
}, TIMEOUT);

afterAll(async () => {
  await stopDevServers();
});

const signedIn = async () => (await registerAccount(client, await createSoftwarePasskey("jive.sh"))).sessionToken;

describe("the organization's npm connection", () => {
  /** The handle of the account that owns `seed`'s organizations; a fixture name, which grants nothing. */
  const ORGANIZATION_OWNER = "organization-owner";
  const seed = async (name: string) => {
    const unique = `${name}-${crypto.randomUUID()}`;
    const repository = { repositoryId: `repo-${unique}`, repositoryOwnerId: `owner-${unique}`, owner: "jive-sh", name: unique };
    const { organizationId } = await organizationOwnedBy(ORGANIZATION_OWNER, { organizationName: unique, repository });
    return { organizationId, repositoryOwner: repository.owner, repositoryName: repository.name };
  };

  /** Stores the organization's token the way the server does, through the component; no person's session can. */
  const saveToken = (organizationId: string) =>
    convex(["run", "npmConnection:save", JSON.stringify({ organizationId, token: "npm-token-value" }), "--component", "accountKeys"]);

  /** The account `seed`'s organizations name as their owner. */
  const ownerSession = () => sessionOfAccountNamed(ORGANIZATION_OWNER);
  const NOT_THE_OWNER = "This account doesn't own this organization.";

  test(
    "another account may not mark an organization's passkey registered, nor read its npm status",
    async () => {
      const seeded = await seed(`no-status-${crypto.randomUUID().slice(0, 8)}`);
      await saveToken(seeded.organizationId);
      const argsOf = (sessionToken: string) => ({ sessionToken, repositoryOwner: seeded.repositoryOwner, repositoryName: seeded.repositoryName });
      const other = await signedIn();
      expect(await refusal(client.action(api.npmSessions.markPasskeyRegistered, argsOf(other)))).toBe(NOT_THE_OWNER);
      expect(await refusal(client.query(api.npmSessions.status, argsOf(other)))).toBe(NOT_THE_OWNER);
      expect(await client.query(api.npmSessions.status, argsOf(await ownerSession()))).toEqual({ hasToken: true, passkeyRegistered: false });
    },
    TIMEOUT,
  );

  test(
    "another account may not read an organization's npm status",
    async () => {
      const seeded = await seed(`status-only-${crypto.randomUUID().slice(0, 8)}`);
      await saveToken(seeded.organizationId);
      const args = { sessionToken: await signedIn(), repositoryOwner: seeded.repositoryOwner, repositoryName: seeded.repositoryName };
      expect(await refusal(client.query(api.npmSessions.status, args))).toBe(NOT_THE_OWNER);
    },
    TIMEOUT,
  );

  test(
    "the owner of one organization is refused another's, and no account acts for an organization with no owner",
    async () => {
      const seeded = await seed(`two-owners-${crypto.randomUUID().slice(0, 8)}`);
      const argsOf = (sessionToken: string, repository: { repositoryOwner: string; repositoryName: string }) => ({
        sessionToken,
        repositoryOwner: repository.repositoryOwner,
        repositoryName: repository.repositoryName,
      });
      const unique = `theirs-${crypto.randomUUID()}`;
      const handle = `other-owner-${crypto.randomUUID().slice(0, 8)}`;
      const theirs = { repositoryOwner: "jive-sh", repositoryName: unique };
      await organizationOwnedBy(handle, {
        organizationName: unique,
        repository: { repositoryId: `repo-${unique}`, repositoryOwnerId: `owner-${unique}`, owner: "jive-sh", name: unique },
      });
      const NOT_OWNED = "This repository is not registered to an organization this account owns.";
      for (const { session, repository } of [
        { session: await sessionOfAccountNamed(handle), repository: seeded },
        { session: await ownerSession(), repository: theirs },
      ]) {
        expect(await refusal(client.query(api.npmSessions.status, argsOf(session, repository)))).toBe(NOT_OWNED);
        expect(await refusal(client.action(api.npmSessions.markPasskeyRegistered, argsOf(session, repository)))).toBe(NOT_OWNED);
      }
      expect(await client.query(api.npmSessions.status, argsOf(await sessionOfAccountNamed(handle), theirs))).toEqual({
        hasToken: false,
        passkeyRegistered: false,
      });

      const ownerless = `ownerless-${crypto.randomUUID()}`;
      await convex([
        "run",
        "seed:organizationWithRepository",
        JSON.stringify({
          organizationName: ownerless,
          repository: { repositoryId: `repo-${ownerless}`, repositoryOwnerId: `owner-${ownerless}`, owner: "jive-sh", name: ownerless },
        }),
      ]);
      expect(await refusal(client.query(api.npmSessions.status, argsOf(await ownerSession(), { repositoryOwner: "jive-sh", repositoryName: ownerless })))).toBe(
        NOT_OWNED,
      );
    },
    TIMEOUT,
  );

  test(
    "the component stores the token on the organization and returns it, and a person's session sees only whether there is one",
    async () => {
      const seeded = await seed("account-keys-token");
      const sessionToken = await ownerSession();
      const args = { sessionToken, repositoryOwner: seeded.repositoryOwner, repositoryName: seeded.repositoryName };
      const organizationId = seeded.organizationId;
      // `convex run` prints nothing when the function returns null.
      const before = await convex(["run", "npmConnection:token", JSON.stringify({ organizationId }), "--component", "accountKeys"]);
      expect(before.trim()).toBe("");
      expect(await client.query(api.npmSessions.status, args)).toEqual({ hasToken: false, passkeyRegistered: false });
      await saveToken(organizationId);
      expect(await client.query(api.npmSessions.status, args)).toEqual({ hasToken: true, passkeyRegistered: false });
      const fromComponent = JSON.parse(await convex(["run", "npmConnection:token", JSON.stringify({ organizationId }), "--component", "accountKeys"]));
      expect(fromComponent).toEqual({ token: "npm-token-value" });
    },
    TIMEOUT,
  );

  test(
    "no person's session reads or replaces the token: npmSessions has no token or save",
    async () => {
      const seeded = await seed("account-keys-no-read");
      const args = { sessionToken: await signedIn(), repositoryOwner: seeded.repositoryOwner, repositoryName: seeded.repositoryName };
      await saveToken(seeded.organizationId);
      for (const { path, extra } of [
        { path: "npmSessions:token", extra: {} },
        { path: "npmSessions:save", extra: { token: "attacker-token" } },
      ]) {
        const failed = await client.action(makeFunctionReference<"action">(path), { ...args, ...extra }).then(
          () => "it answered",
          (cause: unknown) => String(cause),
        );
        expect(failed).toContain("Could not find public function");
      }
      const fromComponent = JSON.parse(
        await convex(["run", "npmConnection:token", JSON.stringify({ organizationId: seeded.organizationId }), "--component", "accountKeys"]),
      );
      expect(fromComponent).toEqual({ token: "npm-token-value" });
    },
    TIMEOUT,
  );

  test(
    "the owner marks the npm connection's passkey registered, and a dead session is refused",
    async () => {
      const seeded = await seed("account-keys-npm-status");
      const sessionToken = await ownerSession();
      const args = { sessionToken, repositoryOwner: seeded.repositoryOwner, repositoryName: seeded.repositoryName };
      await saveToken(seeded.organizationId);

      await client.action(api.npmSessions.markPasskeyRegistered, args);
      expect(await client.query(api.npmSessions.status, args)).toEqual({ hasToken: true, passkeyRegistered: true });

      await client.mutation(api.sessions.signOut, { sessionToken });
      expect(await refusal(client.query(api.npmSessions.status, args))).toContain("no live session");
      expect(await refusal(client.action(api.npmSessions.markPasskeyRegistered, args))).toContain("no live session");
    },
    TIMEOUT,
  );

  test(
    "an unregistered repository is not a dead session",
    async () => {
      // Owning an organization, since an account that owns none is refused before its repository matters.
      await seed("unregistered");
      const sessionToken = await ownerSession();
      const reason = await refusal(
        client.query(api.npmSessions.status, {
          sessionToken,
          repositoryOwner: "nobody",
          repositoryName: "missing",
        }),
      );
      expect(reason).not.toContain("no live session");
      expect(reason).toContain("not registered");
    },
    TIMEOUT,
  );
});
