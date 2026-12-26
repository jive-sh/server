import { v, type Infer } from "convex/values";
import { Array as Arr, Schema } from "effect";
import { ORGANIZATION_REQUIRED_RESOURCES } from "jive-abstract-organization/app/required-resources.js";
import { mintableDeployment, type ConvexServer } from "./convexServers";

export { ORGANIZATION_REQUIRED_RESOURCES };

export const SERVER_DEPLOYING_RESOURCES = ORGANIZATION_REQUIRED_RESOURCES.filter(({ deploysServer }) => deploysServer).map(({ name }) => name);

export const requiredResourceWithName = (name: string) => Arr.findFirst(ORGANIZATION_REQUIRED_RESOURCES, (resource) => resource.name === name);

export const verifiedRepository = v.object({
  id: v.string(),
  immutableId: v.string(),
  ownerImmutableId: v.string(),
  owner: v.string(),
  name: v.string(),
});

const Verification = Schema.fromJsonString(
  Schema.Struct({
    status: Schema.Literal("success"),
    value: Schema.Union([
      Schema.Struct({
        status: Schema.Literal("verified"),
        repository: Schema.Struct({
          id: Schema.NonEmptyString,
          immutableId: Schema.NonEmptyString,
          ownerImmutableId: Schema.NonEmptyString,
          owner: Schema.NonEmptyString,
          name: Schema.NonEmptyString,
        }),
      }),
      Schema.Struct({ status: Schema.Literal("refused"), reason: Schema.String }),
    ]),
  }),
);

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
