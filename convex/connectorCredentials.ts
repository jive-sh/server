import { v } from "convex/values";
import { Effect, Result } from "effect";
import { internal } from "./_generated/api";
import { action, internalQuery } from "./_generated/server";
import { type Connector, type ConnectorCredentialResult } from "./model/connectors";
import { connectorForVariable } from "./model/beforeOption";

/**
 * `connectorCredentials:issue`: a deploy job of Jive's shared pipeline, signed in with its GitHub Actions ID token
 * (`pipelineSessions:signIn`), asks for the pipeline variables its package needs and the repository doesn't set itself
 * (`NPM_TOKEN`), and gets each one a connector its organization connected may hand it (`model/connectors.ts`). Whether
 * the job may hold a credential comes from its own claims, never from the repository (`model/connectorPermissions.ts`).
 */

export const issue = action({
  args: { sessionToken: v.string(), variables: v.array(v.string()) },
  returns: v.object({
    /** Each variable issued, with its value. Secret: the pipeline masks each one before using it. */
    issued: v.record(v.string(), v.string()),
    /** Each variable not issued, and why. */
    refused: v.array(v.object({ variable: v.string(), reason: v.string() })),
  }),
  handler: async (ctx, { sessionToken, variables }) => {
    const requested = [...new Set(variables)];
    const session = await ctx.runQuery(internal.pipelineSessions.pipeline, { sessionToken });
    if (session === null) {
      const reason = "the session token opens no live pipeline session; the deploy job signs in with its GitHub Actions ID token (pipelineSessions:signIn)";
      return { issued: {}, refused: requested.map((variable) => ({ variable, reason })) };
    }
    const organizationName = await ctx.runQuery(internal.connectorCredentials.organizationName, { organizationId: session.organizationId });
    const issued: Record<string, string> = {};
    const refused: Array<{ variable: string; reason: string }> = [];
    const answered = new Map<Connector, ConnectorCredentialResult>();
    for (const variable of requested) {
      const connector = connectorForVariable(variable);
      if (connector === undefined) {
        refused.push({ variable, reason: `no connector Jive holds provides ${variable}; set it as a secret of the repository` });
        continue;
      }
      let answer = answered.get(connector);
      if (answer === undefined) {
        const allowed = await Effect.runPromise(Effect.result(connector.authorize(session)));
        answer = Result.isFailure(allowed)
          ? { status: "refused", reason: `Jive refuses ${connector.name}'s credential: ${allowed.failure.reason}` }
          : await connector.issue(ctx, { session, organizationName });
        answered.set(connector, answer);
        console.log(`${connector.name} for the ${session.environment} deploy job of ${session.repository.owner}/${session.repository.name} at ${session.job.ref} running ${session.job.jobWorkflowRef}: ${answer.status}${answer.status === "refused" ? ` (${answer.reason})` : ""}`);
      }
      if (answer.status === "refused") refused.push({ variable, reason: answer.reason });
      else issued[variable] = answer.variables[variable]!;
    }
    return { issued, refused };
  },
});

export const organizationName = internalQuery({
  args: { organizationId: v.id("organizations") },
  returns: v.string(),
  handler: async (ctx, { organizationId }) => {
    const organization = await ctx.db.get(organizationId);
    return organization !== null ? organization.name : organizationId;
  },
});
