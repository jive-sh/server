import type { Effect } from "effect";
import type { ActionCtx } from "../_generated/server";
import type { ConnectorCredentialRefused } from "./connectorPermissions";
import { githubConnector } from "./githubConnector";
import { npmConnector } from "./npmConnector";
import type { PipelineSession } from "./pipelineSessions";

/**
 * A connector is an outside system an organization connected to Jive (npm and GitHub today; Cloudflare and Expo next),
 * whose credential Jive holds and hands to a pipeline job that may use it, so no repository keeps a secret of its
 * own (Alex, 2026-11-29: "a jive api which vends the right connector tokens to the asking pipeline based on the
 * pipeline step permissions from the OIDC token"). `connectorCredentials:issue` finds the connector by the pipeline
 * variable the job asks for, asks the connector whether the job may hold it, and has it issue the credential.
 */

/** What a connector answers for one job. */
export type ConnectorCredentialResult =
  /** Each pipeline variable the credential is handed to the job as, with its value. Secret: never logged. */
  | { readonly status: "issued"; readonly variables: Readonly<Record<string, string>> }
  | { readonly status: "refused"; readonly reason: string };

/** A job a connector issues to: its live pipeline session, whose organization is the one connected. */
export interface ConnectorCredentialRequest {
  readonly session: PipelineSession;
  readonly organizationName: string;
}

export interface Connector {
  /** The outside system, as an organization connects it: "npm". */
  readonly name: string;
  /**
   * The pipeline variables the connector's credential is handed to a job as, the names a package lists in
   * `jive.cicd.requiredSecrets` (`NPM_TOKEN`). A job asks for variables, so the pipeline needs no list of connectors.
   */
  readonly variables: ReadonlyArray<string>;
  /** Whether the job may hold the credential, from its claims alone (`connectorPermissions.ts`). */
  authorize(session: PipelineSession): Effect.Effect<void, ConnectorCredentialRefused>;
  /** The credential for a job `authorize` allowed, or why there is none (the organization never connected it). */
  issue(ctx: ActionCtx, request: ConnectorCredentialRequest): Promise<ConnectorCredentialResult>;
}

export const CONNECTORS: ReadonlyArray<Connector> = [npmConnector, githubConnector];

/** The connector whose credential a pipeline variable carries, if any. */
export function connectorForVariable(variable: string): Connector | undefined {
  return CONNECTORS.find((connector) => connector.variables.includes(variable));
}
