import type { ConnectorConnectDeclaration } from "jive-abstract-connector";
import type { FunctionReference } from "convex/server";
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
  readonly present?: Ref<"query", { owner: string; organization: string; requestId: string }, DeviceStart | null>;
  readonly ofOrganization?: Ref<"query", { organization: string }, { status: "connected"; connection: string } | { status: "missing" } | SignInRefusal>;
}

export interface OAuthDriver {
  readonly kind: "oauth-pkce";
  readonly declaration: ConnectDeclaration;
  readonly authorizationEndpoint: string;
  readonly clientId: string;
  readonly scopes: ReadonlyArray<string>;
  readonly parameters?: Readonly<Record<string, string>>;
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
  domainHostCloudflare: {
    kind: "device-code",
    declaration: wireDeclaration(connectorIdentity.domainHostCloudflare.connect),
    start: components.domainHostCloudflare.deviceSignIn.start,
    poll: components.domainHostCloudflare.deviceSignIn.poll,
    ofOrganization: components.domainHostCloudflare.connection.ofOrganization,
  },
  gitHostGithub: {
    kind: "device-code",
    sharedGitHub: true,
    declaration: wireDeclaration(connectorIdentity.gitHostGithub.connect),
    start: components.gitHostGithub.deviceSignIn.start,
    poll: components.gitHostGithub.deviceSignIn.poll,
    present: components.gitHostGithub.deviceSignIn.present,
  },
};

export function driverFor(system: string) {
  for (const mount of Object.keys(drivers) as Mount[]) {
    const driver = drivers[mount];
    if (driver !== undefined && connectorIdentity[mount].system === system) return { mount, driver };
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
