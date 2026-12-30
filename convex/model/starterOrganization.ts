/**
 * Renders the starter `jive-abstract-organization` package files committed to an organization's deploying
 * repository when created through `organizations:create` with a pending `git-host` connector.
 *
 * Preinstalls Convex and the chosen `git-host` connector in `package.json`, `src/convex/installed.ts`, and
 * `src/convex/convex.config.ts`, and wires `organizationDefinition.ts`, `teams.ts`, `teamTables`,
 * `sessionSync.ts`, `sessionSyncTables`, `installSessionSyncHttp`, `pendingGitHostHandoffTarget`, and
 * `importPendingHandoff` so the first CI deploy boots the organization server ready to claim and import the sealed
 * handoff connection and receive push-synced sessions.
 */

export const STARTER_ABSTRACT_VERSION = "0.86.0";
export const CONVEX_SELF_MOUNT = "backendHostConvex";
export const STARTER_WORKFLOW_PLATFORM_VERSION = "^6.0.0";

export interface StarterGitHostConnector {
  readonly system: string;
  readonly mount: string;
  readonly packageName: string;
  readonly packageVersion: string;
  readonly identityExport: string;
  readonly configEnv: Readonly<Record<string, string>>;
}

export interface StarterFile {
  readonly path: string;
  readonly content: string;
}

const PIPELINE_YML = `name: CI/CD Pipeline

concurrency:
  group: \${{ github.workflow }}-\${{ github.ref }}\${{ (inputs.package != '' || inputs.version != '' || inputs.expected_head != '') && format('-prepare-{0}', github.run_id) || '' }}
  cancel-in-progress: true

on:
  pull_request:
  push:
  workflow_dispatch:
    inputs:
      package:
        type: string
      version:
        type: string
      expected_head:
        type: string

# A reusable workflow can only reduce the caller's permissions, never raise them. The deploy job needs
# id-token:write for trusted publishing, so the caller grants it here; without it GitHub rejects the
# whole workflow before any job starts, with no logs and no annotation to say why.
permissions:
  contents: read
  id-token: write

jobs:
  pipeline:
    name: Pipeline
    uses: jive-sh/jive/.github/workflows/reusable-pipeline.yml@main
    with:
      package: \${{ inputs.package || '' }}
      version: \${{ inputs.version || '' }}
      expected_head: \${{ inputs.expected_head || '' }}
    secrets: inherit
`;

const CONVEX_JSON = `{
  "functions": "src/convex"
}
`;

const TSCONFIG_JSON = `{
  "compilerOptions": {
    "target": "ESNext",
    "lib": ["ES2024", "DOM"],
    "module": "ESNext",
    "moduleResolution": "Bundler",
    "strict": true,
    "noEmit": true,
    "skipLibCheck": true,
    "isolatedModules": true,
    "resolveJsonModule": true,
    "allowJs": true,
    "types": ["bun"]
  },
  "include": ["src", "test"],
  "exclude": ["node_modules"]
}
`;

const CONVEX_TSCONFIG_JSON = `{
  "compilerOptions": {
    "allowJs": true,
    "strict": true,
    "moduleResolution": "Bundler",
    "jsx": "react-jsx",
    "skipLibCheck": true,
    "allowSyntheticDefaultImports": true,
    "target": "ESNext",
    "lib": ["ES2024", "dom"],
    "forceConsistentCasingInFileNames": true,
    "module": "ESNext",
    "isolatedModules": true,
    "resolveJsonModule": true,
    "noEmit": true
  },
  "include": ["./**/*"],
  "exclude": ["./_generated"]
}
`;

const GITIGNORE = `node_modules
dist
package.schema.json
.env.local
.convex
.home
.files
`;

const ORGANIZATION_TS = `import manifest from "../../package.json";

/**
 * The Jive organization this server is, as \`package.json\` names it for the deploy (\`jive.organization.name\`): the name
 * used to derive its session credentials and identify its connections.
 */
export const organization: string = manifest.jive.organization.name;
`;

const ORGANIZATION_DEFINITION_TS = `import { createOrganization, ORGANIZATION_DEFAULTS } from "jive-abstract-organization/app/index.js";
import { connectors, organization, workflowNames } from "./installed";
import { workflows } from "./installedWorkflows";

export const organizationDefinition = createOrganization({
  ...ORGANIZATION_DEFAULTS,
  name: organization,
  connectors,
  workflowNames,
  workflows,
  teams: [],
});
`;

const SCHEMA_TS = `import { defineSchema } from "convex/server";
import {
  connectorCliTables,
  dependencyTables,
  keyTables,
  resourceTables,
  sessionSyncTables,
  spendingLimitTables,
  teamTables,
  workflowAdmissionTables,
} from "jive-abstract-organization/app/index.js";

export default defineSchema({
  ...resourceTables,
  ...connectorCliTables,
  ...dependencyTables,
  ...spendingLimitTables,
  ...workflowAdmissionTables,
  ...keyTables,
  ...teamTables,
  ...sessionSyncTables,
});
`;

const AUTH_CONFIG_TS = `import type { AuthConfig } from "convex/server";

export default { providers: [] } satisfies AuthConfig;
`;

const INSTALLED_WORKFLOWS_TS = `import type { OrganizationWorkflow } from "jive-abstract-organization/app/index.js";

export const workflows: ReadonlyArray<OrganizationWorkflow> = [];
`;

const CONNECTORS_TS = `import { componentsGeneric } from "convex/server";
import { CONNECTOR_DEFAULTS, connectorFunctions, teamAuth } from "jive-abstract-organization/app/index.js";
import { connectors, organization } from "./installed";
import { organizationDefinition } from "./organizationDefinition";

export const {
  connections,
  serverEnvironment,
  configurePasskeySigners,
  signPasskey,
  runDeploySetup,
  removeResource,
  call,
  issue,
  allow,
  caller,
  connectFromVariable,
  sealForImport,
  pendingGitHostHandoffTarget,
  importPendingHandoff,
  groups,
  startSignIn,
  pollSignIn,
  completeSetupStep,
  markPasskeyVerified,
  discover,
  connect,
  pollConnect,
  disconnect,
  on,
  setProviderDefault,
  clearProviderDefault,
  setBinding,
  removeBinding,
  _storePasskeySigners,
  _passkeySignerMount,
  _cliState,
  _recordConnectionAlias,
  _deleteConnectionAlias,
  _recordPendingConnect,
  _readPendingConnect,
  _clearPendingConnect,
} = connectorFunctions({
  ...CONNECTOR_DEFAULTS,
  ...teamAuth(organizationDefinition.policy),
  organization,
  installed: connectors,
  declaredResources: organizationDefinition.resources,
  workflows: organizationDefinition.workflows,
  components: componentsGeneric(),
});
`;

const TEAMS_TS = `import { componentsGeneric } from "convex/server";
import { teamFunctions } from "jive-abstract-organization/app/index.js";
import { organizationDefinition } from "./organizationDefinition";

export const { bootstrapAdmin, listTeams, listMemberships, myTeams, setMemberTeams, removeMember, syncResourceGrants, _accountTeams } = teamFunctions({
  organization: organizationDefinition,
  components: componentsGeneric(),
});
`;

const DEPENDENCIES_TS = `import { componentsGeneric } from "convex/server";
import { Option } from "effect";
import { DEPENDENCY_DEFAULTS, dependencyFunctions, teamAuth } from "jive-abstract-organization/app/index.js";
import manifest from "../../package.json";
import { connectors, organization } from "./installed";
import { organizationDefinition } from "./organizationDefinition";

export const { add, additions, recordAddition, bindLockRun, readLockRun, clearLockRun, acceptLockResult } = dependencyFunctions({
  ...DEPENDENCY_DEFAULTS,
  ...teamAuth(organizationDefinition.policy),
  organization,
  connectors,
  components: componentsGeneric(),
  dependencies: manifest.dependencies,
  module: "dependencies",
  maybeRepositoryAccounts: Option.none(),
  checkWriteAccess: false,
  maybeSourceHead: Option.none(),
});
`;

const HTTP_TS = `import { componentsGeneric, httpRouter } from "convex/server";
import { Option } from "effect";
import {
  CI_HTTP_DEFAULTS,
  CONNECTOR_DEFAULTS,
  connectorFunctions,
  installCiHttp,
  installSessionSyncHttp,
  lockCallback,
} from "jive-abstract-organization/app/index.js";
import { connectors, organization } from "./installed";

const http = httpRouter();
const functions = connectorFunctions({ ...CONNECTOR_DEFAULTS, organization, installed: connectors, components: componentsGeneric() });
installCiHttp(http, {
  ...CI_HTTP_DEFAULTS,
  organization,
  installed: connectors,
  operations: functions.ci,
  maybeLockPreparation: Option.some(lockCallback("dependencies")),
});
installSessionSyncHttp(http, { organization });
export default http;
`;

const SESSION_SYNC_TS = `import { sessionSyncFunctions } from "jive-abstract-organization/app/index.js";
import { organization } from "./installed";

export const { _applyEvent, _pruneStaleSnapshotSessions, _resolveSession, _resolveWorkerSession, pruneExpired } = sessionSyncFunctions({ organization });
`;

const KEYS_TS = `import { keyFunctions, teamAuth } from "jive-abstract-organization/app/index.js";
import { organization } from "./organization";
import { organizationDefinition } from "./organizationDefinition";

export const {
  initialize,
  createPasskey,
  lookupPasskey,
  listPasskeys,
  signPasskeyAssertion,
  sshPublicKey,
  signWithSshKey,
  lookupPasskeyInternal,
  signSshInternal,
  _keyState,
  _storePasskeyKey,
  _storePasskeyCredential,
  _passkeyForSigning,
  _storeSshKey,
  _sshForSigning,
} = keyFunctions({ organization }, teamAuth(organizationDefinition.policy));
`;

const WORKFLOWS_TS = `import { componentsGeneric } from "convex/server";
import { teamAuth, workflowFunctions } from "jive-abstract-organization/app/index.js";
import { connectors, organization, workflowNames } from "./installed";
import { workflows } from "./installedWorkflows";
import { organizationDefinition } from "./organizationDefinition";

export const {
  list,
  requirements,
  checkNeeds,
  bind,
  unbind,
  register,
  registerOne,
  remove,
  setBudgets,
  provisionResource,
  bindResource,
  unbindResource,
  unboundResources,
  resourceRequirements,
  createTask,
  timerTurnDue,
  moveToFront,
  requeueTask,
  setTaskFields,
  task,
  counts,
  modelGroups,
  installedWorkflows,
  tasksAt,
  stepStats,
  workflow,
  budgets,
  spendingLimit,
  recordSpendingReading,
  take,
  complete,
  findTasks,
  prune,
  stepRuns,
  fail,
  heartbeat,
  startSubWorkflowTasks,
  subWorkflowTaskEnded,
  emitStepTelemetry,
  sweepSubWorkflowTasks,
  resourceOfRun,
  callResource,
} = workflowFunctions(
  {
    workflowNames,
    workflows,
    components: componentsGeneric(),
    connectors: { organization, installed: connectors },
    workerModelResources: {},
    otherUses: [],
  },
  teamAuth(organizationDefinition.policy),
);
`;

const WORKFLOW_VIEW_TS = `import { componentsGeneric } from "convex/server";
import { teamAuth, workflowViewFunctions } from "jive-abstract-organization/app/index.js";
import { organization } from "./installed";
import { workflows } from "./installedWorkflows";
import { organizationDefinition } from "./organizationDefinition";

export const {
  list,
  workflow,
  activityRuntime,
  counts,
  tasksAt,
  stepStats,
  stepRuns,
  task,
  setBudgets,
  setRunLimit,
  spendingLimit,
  setSpendingLimit,
  workflowPause,
  setWorkflowPause,
} = workflowViewFunctions({ organization, workflows, components: componentsGeneric() }, teamAuth(organizationDefinition.policy));
`;

function renderPackageJson(organizationName: string, gitHost: StarterGitHostConnector): string {
  const dependencies: Record<string, string> = {
    "@effect/platform-bun": "4.1.7",
    "@jive-sh/workflow-platform": STARTER_WORKFLOW_PLATFORM_VERSION,
    convex: "1.51.0",
    effect: "4.1.7",
    "jive-abstract-organization": STARTER_ABSTRACT_VERSION,
    "jive-connector-convex": "0.7.0",
    [gitHost.packageName]: gitHost.packageVersion,
  };
  const sortedDependencies = Object.fromEntries(Object.entries(dependencies).sort(([a], [b]) => a.localeCompare(b)));
  return (
    JSON.stringify(
      {
        $schema: "./package.schema.json",
        license: "MIT",
        name: organizationName,
        description: `The ${organizationName} organization: the Convex server that runs its workflows, deployed to the organization's Convex server on Jive.`,
        version: "0.1.0",
        private: true,
        type: "module",
        dependencies: sortedDependencies,
        devDependencies: {
          "@types/bun": "1.4.4",
          typescript: "5.9.3",
        },
        scripts: {
          "jive:cicd:build:plan": "jive-organization cicd build-plan",
          "jive:cicd:build": "jive-organization cicd build",
          "jive:cicd:audit": "jive-organization cicd audit",
          "jive:cicd:deploy:plan": "jive-organization cicd deploy-plan",
          "jive:cicd:upload-artifacts": "jive-organization cicd upload-artifacts",
          "jive:cicd:deploy": "jive-organization cicd deploy",
          typecheck: "tsc --noEmit -p tsconfig.json",
          test: "bun test test",
        },
        jive: {
          organization: {
            name: organizationName,
          },
        },
      },
      (_key, value: unknown) => value,
      2,
    ) + "\n"
  );
}

function renderInstalledTs(gitHost: StarterGitHostConnector): string {
  return `import { convexIdentity } from "jive-connector-convex";
import { ${gitHost.identityExport} } from "${gitHost.packageName}";
import type { InstalledConnector } from "jive-abstract-organization/app/index.js";

export { organization } from "./organization";

export const workflowNames: ReadonlyArray<string> = [];

export const connectors: ReadonlyArray<InstalledConnector> = [
  { mount: "${CONVEX_SELF_MOUNT}", identity: convexIdentity, requestedResources: true, modelGroups: false, movesFrom: [] },
  { mount: "${gitHost.mount}", identity: ${gitHost.identityExport}, requestedResources: true, modelGroups: false, movesFrom: [] },
];
`;
}

function renderConvexConfigTs(gitHost: StarterGitHostConnector): string {
  const envEntries = Object.entries(gitHost.configEnv)
    .map(([key, value]) => `${key}: ${JSON.stringify(value)}`)
    .join(", ");
  const manifestIdent = `${gitHost.mount}Manifest`;
  const componentSpec =
    envEntries.length > 0
      ? `{ component: ${gitHost.mount}, manifest: ${manifestIdent}, env: { ${envEntries} } }`
      : `{ component: ${gitHost.mount}, manifest: ${manifestIdent} }`;
  return `import { defineApp } from "convex/server";
import workflowPlatform from "@jive-sh/workflow-platform/component/convex.config.js";
import backendHostConvex from "jive-connector-convex/convex.config.js";
import backendHostConvexManifest from "jive-connector-convex/package.json";
import ${gitHost.mount} from "${gitHost.packageName}/convex.config.js";
import ${manifestIdent} from "${gitHost.packageName}/package.json";
import { connectorAppEnv, installConnectors, installWorkflows } from "jive-abstract-organization/app/index.js";
import { connectors, workflowNames } from "./installed";

const components = {
  ${CONVEX_SELF_MOUNT}: { component: backendHostConvex, manifest: backendHostConvexManifest, env: {} },
  ${gitHost.mount}: ${componentSpec},
};
const app = defineApp({ env: connectorAppEnv(components) });
installWorkflows({ app, component: workflowPlatform, workflowNames });
installConnectors({ app, installed: connectors, components });

export default app;
`;
}

function renderReadme(organizationName: string, gitHost: StarterGitHostConnector): string {
  return `# ${organizationName}

The organization \`${organizationName}\` on Jive: its Convex server, initialized from
[jive-abstract-organization](https://github.com/jive-sh/jive-abstract-organization) with \`${gitHost.packageName}\`
preinstalled under mount \`${gitHost.mount}\` and \`jive-connector-convex\` under \`${CONVEX_SELF_MOUNT}\`.

Push to \`main\` to run \`.github/workflows/pipeline.yml\` and deploy this organization's Convex server.
`;
}

export function starterOrganizationFiles(input: { readonly organizationName: string; readonly gitHost: StarterGitHostConnector }): ReadonlyArray<StarterFile> {
  const { organizationName, gitHost } = input;
  return [
    { path: "package.json", content: renderPackageJson(organizationName, gitHost) },
    { path: "convex.json", content: CONVEX_JSON },
    { path: "tsconfig.json", content: TSCONFIG_JSON },
    { path: ".gitignore", content: GITIGNORE },
    { path: "README.md", content: renderReadme(organizationName, gitHost) },
    { path: ".github/workflows/pipeline.yml", content: PIPELINE_YML },
    { path: "src/convex/tsconfig.json", content: CONVEX_TSCONFIG_JSON },
    { path: "src/convex/organization.ts", content: ORGANIZATION_TS },
    { path: "src/convex/organizationDefinition.ts", content: ORGANIZATION_DEFINITION_TS },
    { path: "src/convex/installed.ts", content: renderInstalledTs(gitHost) },
    { path: "src/convex/installedWorkflows.ts", content: INSTALLED_WORKFLOWS_TS },
    { path: "src/convex/convex.config.ts", content: renderConvexConfigTs(gitHost) },
    { path: "src/convex/schema.ts", content: SCHEMA_TS },
    { path: "src/convex/auth.config.ts", content: AUTH_CONFIG_TS },
    { path: "src/convex/connectors.ts", content: CONNECTORS_TS },
    { path: "src/convex/teams.ts", content: TEAMS_TS },
    { path: "src/convex/dependencies.ts", content: DEPENDENCIES_TS },
    { path: "src/convex/http.ts", content: HTTP_TS },
    { path: "src/convex/sessionSync.ts", content: SESSION_SYNC_TS },
    { path: "src/convex/keys.ts", content: KEYS_TS },
    { path: "src/convex/workflows.ts", content: WORKFLOWS_TS },
    { path: "src/convex/workflowView.ts", content: WORKFLOW_VIEW_TS },
  ];
}
