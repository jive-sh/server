import { Array as Arr, Option, String as Str, Struct } from "effect";
import { digitalOceanOAuth } from "jive-connector-digitalocean";
import { jiraOAuth } from "jive-connector-jira";
import type { ConnectorConnectDeclaration, ResourceTypeRef } from "jive-abstract-connector";
import type { FunctionArgs, FunctionReference, FunctionReturnType } from "convex/server";
import { CALLBACK_PATH } from "./connectorOAuth";
import { components } from "../_generated/api";
import { connectorIdentity } from "./connectorIdentity";
import type { ConnectDeclaration, SignInResult } from "./connectorSignInContract";
import { optionalField } from "./optionalField";

/** A connector's call as every connector of its kind makes it: one connector's own, without the name of its mount. */
type CallLike<Call extends FunctionReference<"action" | "query", "internal">> = FunctionReference<
  Call["_type"],
  "internal",
  FunctionArgs<Call>,
  FunctionReturnType<Call>
>;
type DeviceSignIn = typeof components.gitHostGithub.deviceSignIn;

export type DeviceStart = Extract<FunctionReturnType<DeviceSignIn["start"]>, { status: "started" }>;

export interface DeviceDriver {
  readonly kind: "device-code";
  readonly declaration: ConnectDeclaration;
  readonly requested: ReadonlyArray<ResourceTypeRef>;
  /** Whether one sign-in serves every organization its owner has, as GitHub's does. */
  readonly sharedGitHub: boolean;
  readonly start: CallLike<DeviceSignIn["start"]>;
  readonly poll: CallLike<DeviceSignIn["poll"]>;
  readonly present: CallLike<DeviceSignIn["present"]>;
}

export interface OAuthDriver {
  readonly kind: "oauth-pkce";
  readonly declaration: ConnectDeclaration;
  readonly requested: ReadonlyArray<ResourceTypeRef>;
  readonly authorizationEndpoint: string;
  readonly clientId: string;
  readonly scopes: ReadonlyArray<string>;
  readonly parameters: Readonly<Record<string, string>>;
  readonly requiresManagedTarget: boolean;
  readonly connect: CallLike<typeof components.computeDigitalOcean.connection.connect>;
}

export type ConnectorDriver = DeviceDriver | OAuthDriver;
type Mount = keyof typeof connectorIdentity;

export function wireDeclaration(declaration: ConnectorConnectDeclaration): ConnectDeclaration {
  return {
    inputs: declaration.inputs.map(({ name, input }) => ({
      name,
      input: input._tag === "Choice" ? { _tag: "Choice", options: [...input.options] } : { _tag: "FreeText" },
    })),
    steps: declaration.steps.map(({ kind }) => ({ kind })),
  };
}

const nonEmptyVariable = (name: string): Option.Option<string> => Option.filter(Option.fromUndefinedOr(process.env[name]), Str.isNonEmpty);

/** The OAuth client of a system whose client is this deployment's own, once its secret and this server's callback address are set with it. */
const oauthClientId = (prefix: "JIRA"): Option.Option<string> =>
  Option.flatMap(
    Option.all({
      clientId: nonEmptyVariable(prefix + "_OAUTH_CLIENT_ID"),
      secret: nonEmptyVariable(prefix + "_OAUTH_CLIENT_SECRET"),
      redirectUri: nonEmptyVariable(prefix + "_OAUTH_REDIRECT_URI"),
      site: Option.filter(nonEmptyVariable("CONVEX_SITE_URL"), (site) => URL.canParse(site)),
    }),
    ({ clientId, redirectUri, site }) => (redirectUri === new URL(CALLBACK_PATH, site).href ? Option.some(clientId) : Option.none()),
  );

const always = (driver: ConnectorDriver) => () => Option.some(driver);

/** How each mounted connector signs in; none while this deployment lacks what its sign-in needs. */
const drivers: Readonly<Record<Mount, () => Option.Option<ConnectorDriver>>> = {
  backendHostConvex: always({
    kind: "device-code",
    sharedGitHub: false,
    declaration: wireDeclaration(connectorIdentity.backendHostConvex.signIn.declaration),
    requested: [{ provider: "backend-host", resourceType: "server" }],
    start: components.backendHostConvex.deviceSignIn.start,
    poll: components.backendHostConvex.deviceSignIn.poll,
    present: components.backendHostConvex.deviceSignIn.present,
  }),
  computeDigitalOcean: always({
    kind: "oauth-pkce",
    ...digitalOceanOAuth,
    parameters: {},
    requiresManagedTarget: false,
    declaration: wireDeclaration(connectorIdentity.computeDigitalOcean.signIn.declaration),
    requested: [
      { provider: "compute", resourceType: "worker" },
      { provider: "compute", resourceType: "filesystem" },
    ],
    connect: components.computeDigitalOcean.connection.connect,
  }),
  domainHostCloudflare: always({
    kind: "device-code",
    sharedGitHub: false,
    declaration: wireDeclaration(connectorIdentity.domainHostCloudflare.signIn.declaration),
    requested: [
      { provider: "domain-host", resourceType: "zone" },
      { provider: "domain-host", resourceType: "record" },
    ],
    start: components.domainHostCloudflare.deviceSignIn.start,
    poll: components.domainHostCloudflare.deviceSignIn.poll,
    present: components.domainHostCloudflare.deviceSignIn.present,
  }),
  gitHostGithub: always({
    kind: "device-code",
    sharedGitHub: true,
    declaration: wireDeclaration(connectorIdentity.gitHostGithub.signIn.declaration),
    requested: [
      { provider: "git-host", resourceType: "organization" },
      { provider: "git-host", resourceType: "repository" },
      { provider: "static-site-host", resourceType: "site" },
    ],
    start: components.gitHostGithub.deviceSignIn.start,
    poll: components.gitHostGithub.deviceSignIn.poll,
    present: components.gitHostGithub.deviceSignIn.present,
  }),
  packageRegistryNpm: always({
    kind: "device-code",
    sharedGitHub: false,
    declaration: wireDeclaration(connectorIdentity.packageRegistryNpm.signIn.declaration),
    requested: [
      { provider: "package-registry", resourceType: "organization" },
      { provider: "package-registry", resourceType: "package" },
    ],
    start: components.packageRegistryNpm.deviceSignIn.start,
    poll: components.packageRegistryNpm.deviceSignIn.poll,
    present: components.packageRegistryNpm.deviceSignIn.present,
  }),
  taskBoardJira: () =>
    Option.map(oauthClientId("JIRA"), (clientId) => ({
      kind: "oauth-pkce",
      ...jiraOAuth,
      clientId,
      requiresManagedTarget: false,
      declaration: wireDeclaration(connectorIdentity.taskBoardJira.signIn.declaration),
      requested: [
        { provider: "task-board", resourceType: "board" },
        { provider: "task-board", resourceType: "task" },
      ],
      connect: components.taskBoardJira.connection.connect,
    })),
};

/** The mounted connector of a system, and how it signs in; none for a system not installed here, or that can't sign in yet. */
export const installedDriver = (system: string): Option.Option<{ readonly mount: Mount; readonly driver: ConnectorDriver }> =>
  Arr.findFirst(Struct.keys(connectorIdentity), (mount) =>
    connectorIdentity[mount].system === system ? Option.map(drivers[mount](), (driver) => ({ mount, driver })) : Option.none(),
  );

export function showDevice(instructions: DeviceStart, pollAfterMs = instructions.pollAfterMs): SignInResult {
  const { requestId, verificationUrl, userCode, expiresAt } = instructions;
  return {
    status: "waiting",
    requestId,
    step: {
      kind: "device-code",
      verificationUrl,
      userCode,
      expiresAt,
      pollAfterMs,
      ...optionalField("verificationUrlComplete", Option.fromUndefinedOr(instructions.verificationUrlComplete)),
    },
  };
}
