import { v } from "convex/values";
import { Effect, Option, Record, Result } from "effect";
import { internal } from "./_generated/api";
import { action, internalQuery, type ActionCtx } from "./_generated/server";
import { connectorProviding, type Connector, type ConnectorCredentialRequest, type ConnectorCredentialResult } from "./model/connectors";

/**
 * `connectorCredentials:issue`: a deploy job of Jive's shared pipeline, signed in with its GitHub Actions ID token
 * (`pipelineSessions:signIn`), asks for the pipeline variables its package needs and the repository doesn't set itself
 * (`NPM_TOKEN`), and gets each one a connector its organization connected may hand it (`model/connectors.ts`). Whether
 * the job may hold a credential comes from its own claims, never from the repository (`model/connectorPermissions.ts`).
 */

/** Asks the connector whether the job may hold its credential, and for the credential. */
async function askConnector(ctx: ActionCtx, connector: Connector, request: ConnectorCredentialRequest): Promise<ConnectorCredentialResult> {
  const { session } = request;
  const allowed = await Effect.runPromise(Effect.result(connector.authorize(session)));
  const answer: ConnectorCredentialResult = Result.isFailure(allowed)
    ? { status: "refused", reason: `Jive refuses ${connector.name}'s credential: ${allowed.failure.reason}` }
    : await connector.issue(ctx, request);
  console.log(
    `${connector.name} for the ${session.environment} deploy job of ${session.repository.owner}/${session.repository.name} at ${session.job.ref} running ${session.job.jobWorkflowRef}: ${answer.status}${answer.status === "refused" ? ` (${answer.reason})` : ""}`,
  );
  return answer;
}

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
    const maybeSession = Option.fromNullOr(await ctx.runQuery(internal.pipelineSessions.pipeline, { sessionToken }));
    if (Option.isNone(maybeSession)) {
      const reason = "the session token opens no live pipeline session; the deploy job signs in with its GitHub Actions ID token (pipelineSessions:signIn)";
      return { issued: {}, refused: requested.map((variable) => ({ variable, reason })) };
    }
    const session = maybeSession.value;
    const organizationName = await ctx.runQuery(internal.connectorCredentials.organizationName, { organizationId: session.organizationId });
    const issued: Record<string, string> = {};
    const refused: Array<{ variable: string; reason: string }> = [];
    const answered = new Map<Connector, ConnectorCredentialResult>();
    for (const variable of requested) {
      const maybeConnector = connectorProviding(variable);
      if (Option.isNone(maybeConnector)) {
        refused.push({ variable, reason: `no connector Jive holds provides ${variable}; set it as a secret of the repository` });
        continue;
      }
      const connector = maybeConnector.value;
      const maybeAnswered = Option.fromUndefinedOr(answered.get(connector));
      const answer = Option.isSome(maybeAnswered) ? maybeAnswered.value : await askConnector(ctx, connector, { session, organizationName });
      answered.set(connector, answer);
      if (answer.status === "refused") refused.push({ variable, reason: answer.reason });
      else
        issued[variable] = Option.getOrThrowWith(
          Record.get(answer.variables, variable),
          () => new Error(`${connector.name} issued no ${variable}, which it says it provides`),
        );
    }
    return { issued, refused };
  },
});

export const organizationName = internalQuery({
  args: { organizationId: v.id("organizations") },
  returns: v.string(),
  handler: async (ctx, { organizationId }) =>
    Option.match(Option.fromNullOr(await ctx.db.get(organizationId)), { onNone: () => organizationId, onSome: ({ name }) => name }),
});
