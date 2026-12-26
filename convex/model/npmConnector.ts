import { Option } from "effect";
import { components } from "../_generated/api";
import { authorizeSharedPipelineDeployJob } from "./connectorPermissions";
import type { Connector } from "./connectors";

/**
 * npm: the organization's npm token, which `accountKeys` holds sealed (`npmConnection`), handed to the shared
 * pipeline's deploy job as `NPM_TOKEN`, which jive-abstract-library publishes with.
 *
 * It is the organization's stored token itself, not one minted per job: npm creates a token only with the account's
 * password and a one-time password ("Always required for this endpoint", and a token that bypasses 2FA is refused
 * outright: https://api-docs.npmjs.com/#tag/Tokens/operation/createToken), and answering npm's second factor
 * unattended is another piece of work. So the token's packages and expiry are the ones it was created with; once
 * that work lands, this connector mints each job a token limited to its repository's packages, for a day.
 */
export const npmConnector: Connector = {
  name: "npm",
  variables: ["NPM_TOKEN"],
  authorize: (session) => authorizeSharedPipelineDeployJob(session.job),
  issue: async (ctx, { session, organizationName }) =>
    Option.match(Option.fromNullOr(await ctx.runAction(components.accountKeys.npmConnection.token, { organizationId: session.organizationId })), {
      onNone: () => ({ status: "refused" as const, reason: `the organization ${organizationName} has not connected an npm account to Jive` }),
      onSome: ({ token }) => ({ status: "issued" as const, variables: { NPM_TOKEN: token } }),
    }),
};
