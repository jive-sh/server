import { Option } from "effect";
import { JIVE_API_AUDIENCE } from "./model/githubActions";
import { GIT_HOST_PIPELINE_IDENTITIES } from "./model/pipelineIdentity";

/**
 * Pipelines sign in with their git host's OIDC token (design doc §4a): one provider per git host connector an
 * organization can choose (`model/pipelineIdentity.ts`), with the issuer and key set its `pipelineIdentity` declares. A
 * key set's address need not be the `/.well-known/jwks.json` Convex's plain OIDC provider expects (GitHub's is
 * `/.well-known/jwks`), hence `customJwt`. `GITHUB_ACTIONS_JWKS`, when set, replaces the key set's address so tests can
 * sign tokens of their own against a local backend.
 */
export default {
  providers: Object.values(GIT_HOST_PIPELINE_IDENTITIES).map((identity) => ({
    type: "customJwt" as const,
    issuer: identity.issuer,
    jwks: Option.getOrElse(Option.fromUndefinedOr(process.env["GITHUB_ACTIONS_JWKS"]), () => identity.jwksUrl),
    algorithm: "RS256" as const,
    applicationID: JIVE_API_AUDIENCE,
  })),
};
