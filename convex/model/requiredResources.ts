import { v, type Infer } from "convex/values";
import { Schema } from "effect";
import { ORGANIZATION_REQUIRED_RESOURCES } from "jive-abstract-organization/app/required-resources.js";
import { mintableDeployment, type ConvexServer } from "./convexServers";

export { ORGANIZATION_REQUIRED_RESOURCES };

export const SERVER_DEPLOYING_RESOURCES = ORGANIZATION_REQUIRED_RESOURCES.filter(({ deploysServer }) => deploysServer).map(({ name }) => name);

export const requiredResourceNamed = (name: string) => ORGANIZATION_REQUIRED_RESOURCES.find((resource) => resource.name === name);

export const verifiedRepository = v.object({
  id: v.string(), immutableId: v.string(), ownerImmutableId: v.string(), owner: v.string(), name: v.string(),
});

const Verification = Schema.fromJsonString(Schema.Struct({ status: Schema.Literal("success"), value: Schema.Union([
  Schema.Struct({
    status: Schema.Literal("verified"),
    repository: Schema.Struct({
      id: Schema.NonEmptyString, immutableId: Schema.NonEmptyString, ownerImmutableId: Schema.NonEmptyString,
      owner: Schema.NonEmptyString, name: Schema.NonEmptyString,
    }),
  }),
  Schema.Struct({ status: Schema.Literal("refused"), reason: Schema.String }),
]) }));

type Choice = { resource: string; connection: string; instance: string };
export type VerificationResult = Verified | Refusal;
type Verified = { status: "verified"; repository: Infer<typeof verifiedRepository> };
type Refusal = { status: "refused"; reason: string };
const refused = (reason: string): Refusal => ({ status: "refused", reason });

/** The deploy target must be Jive's own managed Convex project before Jive accepts its claim about a repository. */
export async function verifyRequiredRepository(input: {
  organization: string;
  server: ConvexServer;
  ownerToken: string;
  choice: Choice;
}): Promise<VerificationResult> {
  if (input.server.hosting !== "managed") {
    return refused("A self-hosted server needs independent proof of repository control.");
  }
  try {
    const target = await mintableDeployment({ organizationName: input.organization, server: input.server });
    if (target.status === "refused") return target;
    const url = target.deployment.deploymentUrl;
    if (!/^https:\/\/[a-z0-9-]+\.convex\.cloud$/.test(url)) return refused("The organization server has no managed Convex address.");
    const response = await fetch(`${url}/api/action`, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
      headers: { authorization: `Bearer ${input.ownerToken}`, "content-type": "application/json" },
      body: JSON.stringify({ path: "connectors:verifyRepositoryChoice", args: input.choice, format: "json" }),
    });
    if (!response.ok) return refused("The organization server could not verify the repository.");
    const { value: answer } = Schema.decodeUnknownSync(Verification)(await response.text());
    if (answer.status === "refused") return answer;
    return answer.repository.id === input.choice.instance ? answer : refused("The organization server verified a different repository.");
  } catch {
    return refused("The organization server could not verify the repository.");
  }
}

const githubId = Schema.Int.check(Schema.isGreaterThan(0));
const githubUser = Schema.Struct({ id: githubId, login: Schema.NonEmptyString });
const githubRepository = Schema.Struct({
  id: githubId, owner: githubUser, name: Schema.NonEmptyString, default_branch: Schema.NonEmptyString,
  permissions: Schema.Struct({ admin: Schema.Boolean }),
});
const collaborator = Schema.Struct({ permission: Schema.String, user: githubUser });

/** Called inside the core action that owns a proof credential. Never serialize the credential into a Convex call. */
export async function verifyGitHubAdministrator(
  token: string,
  target: { owner: string; repository: string },
  request: typeof fetch = fetch,
) {
  const refused = () => ({ status: "refused" as const, reason: "GitHub could not confirm repository administrator access." });
  const signal = AbortSignal.timeout(15_000);
  const read = async (path: string) => {
    const response = await request(`https://api.github.com${path}`, {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json" }, redirect: "error", signal,
    });
    if (!response.ok) throw new Error("GitHub request failed.");
    return response.json();
  };
  try {
    const user = Schema.decodeUnknownSync(githubUser)(await read("/user"));
    const path = `/repos/${encodeURIComponent(target.owner)}/${encodeURIComponent(target.repository)}`;
    const repository = Schema.decodeUnknownSync(githubRepository)(await read(path));
    if (!repository.permissions.admin ||
        repository.owner.login.toLowerCase() !== target.owner.toLowerCase() || repository.name.toLowerCase() !== target.repository.toLowerCase()) return refused();
    // Require admin in the response carrying the immutable ids as well as for the authenticated login.
    const permission = Schema.decodeUnknownSync(collaborator)(await read(
      `${path}/collaborators/${encodeURIComponent(user.login)}/permission`,
    ));
    if (permission.permission !== "admin" || permission.user.id !== user.id ||
        permission.user.login.toLowerCase() !== user.login.toLowerCase()) return refused();
    return {
      status: "verified" as const,
      repository: { id: `${repository.owner.login}/${repository.name}`, owner: repository.owner.login, name: repository.name,
        immutableId: String(repository.id), ownerImmutableId: String(repository.owner.id) },
      evidence: { defaultBranch: repository.default_branch, authenticatedUserId: String(user.id),
        collaboratorUserId: String(permission.user.id), permission: permission.permission },
    };
  } catch {
    return refused();
  }
}
