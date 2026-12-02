import { convexOAuth } from "jive-connector-backend-host-convex";
import { digitalOceanOAuth } from "jive-connector-compute-digitalocean";
import { jiraOAuth } from "jive-connector-task-board-jira";
import type { ConnectorConnectDeclaration } from "jive-abstract-connector";
import type { FunctionReference } from "convex/server";
import { CALLBACK_PATH } from "./connectorOAuth";
import { components } from "../_generated/api";
import { connectorIdentity } from "./connectorIdentity";
import type { ConnectDeclaration, SignInRefusal, SignInResult } from "./connectorSignInContract";

export type OrganizationUse = { organization: string; reach: string[] };
export type DeviceStart = {
  status: "started"; requestId: string; verificationUrl: string; verificationUrlComplete?: string;
  userCode: string; expiresAt: number; pollAfterMs: number;
};
type DevicePoll =
  | { status: "connected"; account: string; connectionId?: string; previousNotEnded?: string }
  | { status: "pending"; pollAfterMs: number }
  | { status: "denied"; reason: string }
  | { status: "expired" }
  | SignInRefusal;

type Ref<Kind extends "action" | "query", Args extends Record<string, any>, Result> = FunctionReference<Kind, "internal", Args, Result>;
export interface DeviceDriver {
  readonly kind: "device-code";
  readonly declaration: ConnectDeclaration;
  readonly sharedGitHub?: true;
  readonly start: Ref<"action", { owner: string; organization: string; inputs?: Record<string, string> }, DeviceStart | SignInRefusal>;
  readonly poll: Ref<"action", { owner: string; requestId: string; organization?: string; uses: OrganizationUse[] }, DevicePoll>;
  readonly present: Ref<"query", { owner: string; organization: string; requestId: string }, DeviceStart | null>;
}

export interface OAuthDriver {
  readonly kind: "oauth-pkce";
  readonly declaration: ConnectDeclaration;
  readonly authorizationEndpoint: string;
  readonly clientId: string;
  readonly scopes: ReadonlyArray<string>;
  readonly parameters?: Readonly<Record<string, string>>;
  readonly requiresManagedTarget?: true;
  readonly connect: Ref<"action", { organization: string; reach: string[]; blob: string },
    { status: "connected"; connection: string; account: { id: string; name: string }; previousNotEnded?: string } | SignInRefusal>;
}

export type ConnectorDriver = DeviceDriver | OAuthDriver;
type Mount = keyof typeof connectorIdentity;

export function wireDeclaration(declaration: ConnectorConnectDeclaration): ConnectDeclaration {
  return {
    inputs: declaration.inputs.map(({ name, input }) => ({ name,
      input: input._tag === "Choice" ? { _tag: "Choice", options: [...input.options] } : { _tag: "FreeText" },
    })),
    steps: declaration.steps.map(({ kind }) => ({ kind })),
  };
}

const drivers: Partial<Record<Mount, ConnectorDriver>> = {
  computeDigitalOcean: {
    kind: "oauth-pkce", ...digitalOceanOAuth,
    declaration: wireDeclaration(connectorIdentity.computeDigitalOcean.connect),
    connect: components.computeDigitalOcean.connection.connect,
  },
  staticSiteHostGithubPages: {
    kind: "device-code", sharedGitHub: true,
    declaration: wireDeclaration(connectorIdentity.staticSiteHostGithubPages.connect),
    start: components.staticSiteHostGithubPages.deviceSignIn.start,
    poll: components.staticSiteHostGithubPages.deviceSignIn.poll,
    present: components.staticSiteHostGithubPages.deviceSignIn.present,
  },
  domainHostCloudflare: {
    kind: "device-code",
    declaration: wireDeclaration(connectorIdentity.domainHostCloudflare.connect),
    start: components.domainHostCloudflare.deviceSignIn.start,
    poll: components.domainHostCloudflare.deviceSignIn.poll,
    present: components.domainHostCloudflare.deviceSignIn.present,
  },
  gitHostGithub: {
    kind: "device-code",
    sharedGitHub: true,
    declaration: wireDeclaration(connectorIdentity.gitHostGithub.connect),
    start: components.gitHostGithub.deviceSignIn.start,
    poll: components.gitHostGithub.deviceSignIn.poll,
    present: components.gitHostGithub.deviceSignIn.present,
  },
  packageRegistryNpm: {
    kind: "device-code",
    declaration: wireDeclaration(connectorIdentity.packageRegistryNpm.connect),
    start: components.packageRegistryNpm.deviceSignIn.start,
    poll: components.packageRegistryNpm.deviceSignIn.poll,
    present: components.packageRegistryNpm.deviceSignIn.present,
  },
};

function oauthClientId(prefix: "CONVEX" | "JIRA"): string | undefined {
  const clientId = process.env[prefix + "_OAUTH_CLIENT_ID"];
  const site = process.env.CONVEX_SITE_URL;
  if (!clientId || !process.env[prefix + "_OAUTH_CLIENT_SECRET"] || !site || !URL.canParse(site)) return undefined;
  return process.env[prefix + "_OAUTH_REDIRECT_URI"] === new URL(CALLBACK_PATH, site).href ? clientId : undefined;
}

function jiraDriver(): OAuthDriver | undefined {
  const clientId = oauthClientId("JIRA");
  if (clientId === undefined) return undefined;
  return { kind: "oauth-pkce", ...jiraOAuth, clientId,
    declaration: wireDeclaration(connectorIdentity.taskBoardJira.connect), connect: components.taskBoardJira.connection.connect };
}

function convexDriver(): OAuthDriver | undefined {
  const clientId = oauthClientId("CONVEX");
  if (clientId === undefined) return undefined;
  return { kind: "oauth-pkce", ...convexOAuth, clientId, requiresManagedTarget: true,
    declaration: wireDeclaration(connectorIdentity.backendHostConvex.connect), connect: components.backendHostConvex.connection.connect };
}

export function driverFor(system: string) {
  for (const mount of Object.keys(connectorIdentity) as Mount[]) {
    if (connectorIdentity[mount].system !== system) continue;
    const driver = mount === "taskBoardJira" ? jiraDriver() : mount === "backendHostConvex" ? convexDriver() : drivers[mount];
    if (driver !== undefined) return { mount, driver };
  }
  return null;
}

export function showDevice(instructions: DeviceStart, pollAfterMs = instructions.pollAfterMs): SignInResult {
  const { requestId, verificationUrl, verificationUrlComplete, userCode, expiresAt } = instructions;
  return {
    status: "waiting", requestId,
    step: { kind: "device-code", verificationUrl, userCode, expiresAt, pollAfterMs,
      ...(verificationUrlComplete === undefined ? {} : { verificationUrlComplete }) },
  };
}
