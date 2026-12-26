import { Array as Arr, type Option } from "effect";
import { githubIdentity } from "jive-connector-github";
import type { GitHostPipelineIdentity } from "jive-resource-provider-git-host";

/**
 * How each git host connector an organization can choose its infrastructure repository through identifies its
 * pipelines: the issuer of their OIDC tokens, where its keys are, and the names of the claims Jive checks. Each comes
 * from the connector's own `pipelineIdentity` (`jive-resource-provider-git-host`), never from this server, by provider. The connector component runs on the organization server. This module imports no Convex function,
 * so `auth.config.ts` can read it.
 */
export const GIT_HOST_PIPELINE_IDENTITIES: Readonly<Record<string, GitHostPipelineIdentity>> = {
  github: githubIdentity.pipelineIdentity,
};

/** The pipeline identity whose issuer signed a token, by its `iss`; none for an issuer no git host connector names. */
export const pipelineIdentityIssuedBy = (issuer: unknown): Option.Option<GitHostPipelineIdentity> =>
  Arr.findFirst(Object.values(GIT_HOST_PIPELINE_IDENTITIES), (identity) => identity.issuer === issuer);
