import { digitalOceanOAuth } from "jive-connector-digitalocean";
import { jiraOAuth } from "jive-connector-jira";
import type { ConnectorConnectDeclaration, ResourceTypeRef } from "jive-abstract-connector";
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
  readonly requested: ReadonlyArray<ResourceTypeRef>;
  readonly sharedGitHub?: true;
  readonly start: Ref<"action", { owner: string; organization: string; inputs?: Record<string, string>; requested: Array<{ provider: string; resourceType: string }> }, DeviceStart | SignInRefusal>;
  readonly poll: Ref<"action", { owner: string; requestId: string; organization?: string; uses: OrganizationUse[] }, DevicePoll>;
  readonly present: Ref<"query", { owner: string; organization: string; requestId: string }, DeviceStart | null>;
}

export interface OAuthDriver {
  readonly kind: "oauth-pkce";
  readonly declaration: ConnectDeclaration;
  readonly requested: ReadonlyArray<ResourceTypeRef>;
  readonly authorizationEndpoint: string;
  readonly clientId: string;
  readonly scopes: ReadonlyArray<string>;
  readonly parameters?: Readonly<Record<string, string>>;
  readonly requiresManagedTarget?: true;
  readonly connect: Ref<"action", { organization: string; reach: string[]; blob: string; requested: Array<{ provider: string; resourceType: string }> },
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
  backendHostConvex: {
    kind: "device-code",
    declaration: wireDeclaration(connectorIdentity.backendHostConvex.connect),
    requested: [{ provider: "backend-host", resourceType: "server" }],
    start: components.backendHostConvex.deviceSignIn.start,
    poll: components.backendHostConvex.deviceSignIn.poll,
    present: components.backendHostConvex.deviceSignIn.present,
  },
  computeDigitalOcean: {
    kind: "oauth-pkce", ...digitalOceanOAuth,
    declaration: wireDeclaration(connectorIdentity.computeDigitalOcean.connect),
    requested: [{ provider: "compute", resourceType: "worker" }, { provider: "compute", resourceType: "filesystem" }],
    connect: components.computeDigitalOcean.connection.connect,
  },
  domainHostCloudflare: {
    kind: "device-code",
    declaration: wireDeclaration(connectorIdentity.domainHostCloudflare.connect),
    requested: [{ provider: "domain-host", resourceType: "zone" }, { provider: "domain-host", resourceType: "record" }],
    start: components.domainHostCloudflare.deviceSignIn.start,
    poll: components.domainHostCloudflare.deviceSignIn.poll,
    present: components.domainHostCloudflare.deviceSignIn.present,
  },
  gitHostGithub: {
    kind: "device-code",
    sharedGitHub: true,
    declaration: wireDeclaration(connectorIdentity.gitHostGithub.connect),
    requested: [
      { provider: "git-host", resourceType: "organization" },
      { provider: "git-host", resourceType: "repository" },
      { provider: "static-site-host", resourceType: "site" },
    ],
    start: components.gitHostGithub.deviceSignIn.start,
    poll: components.gitHostGithub.deviceSignIn.poll,
    present: components.gitHostGithub.deviceSignIn.present,
  },
  packageRegistryNpm: {
    kind: "device-code",
    declaration: wireDeclaration(connectorIdentity.packageRegistryNpm.connect),
    requested: [{ provider: "package-registry", resourceType: "organization" }, { provider: "package-registry", resourceType: "package" }],
    start: components.packageRegistryNpm.deviceSignIn.start,
    poll: components.packageRegistryNpm.deviceSignIn.poll,
    present: components.packageRegistryNpm.deviceSignIn.present,
  },
};

function oauthClientId(prefix: "JIRA"): string | undefined {
  const clientId = process.env[prefix + "_OAUTH_CLIENT_ID"];
  const site = process.env.CONVEX_SITE_URL;
  if (!clientId || !process.env[prefix + "_OAUTH_CLIENT_SECRET"] || !site || !URL.canParse(site)) return undefined;
  return process.env[prefix + "_OAUTH_REDIRECT_URI"] === new URL(CALLBACK_PATH, site).href ? clientId : undefined;
}

function jiraDriver(): OAuthDriver | undefined {
  const clientId = oauthClientId("JIRA");
  if (clientId === undefined) return undefined;
  return {
    kind: "oauth-pkce", ...jiraOAuth, clientId,
    declaration: wireDeclaration(connectorIdentity.taskBoardJira.connect),
    requested: [{ provider: "task-board", resourceType: "board" }, { provider: "task-board", resourceType: "task" }],
    connect: components.taskBoardJira.connection.connect,
  };
}

export function driverFor(system: string) {
  for (const mount of Object.keys(connectorIdentity) as Mount[]) {
    if (connectorIdentity[mount].system !== system) continue;
    const driver = mount === "taskBoardJira" ? jiraDriver() : drivers[mount];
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
