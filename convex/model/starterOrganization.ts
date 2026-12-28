/**
 * Renders the starter `jive-abstract-organization` package files committed to an organization's deploying repository
 * when created through `organizations:create` with a pending `git-host` connector.
 *
 * Preinstalls the chosen `git-host` connector in `package.json`, `src/convex/installed.ts`, and
 * `src/convex/convex.config.ts` so the first CI deploy boots the organization server ready to claim the sealed
 * handoff connection.
 */

export const STARTER_ABSTRACT_VERSION = "0.39.0";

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

const ORGANIZATION_TS = `import manifest from "../../package.json"

/**
 * The Jive organization this server is, as \`package.json\` names it for the deploy (\`jive.organization.name\`): the name
 * its connectors keep its connections under, and the audience of every token for it.
 */
export const organization: string = manifest.jive.organization.name
`;

const SCHEMA_TS = `import { defineSchema } from "convex/server"
import { connectorCliTables, dependencyTables, keyTables, resourceTables, spendingLimitTables, workflowAdmissionTables } from "jive-abstract-organization/app/index.js"

export default defineSchema({ ...resourceTables, ...connectorCliTables, ...dependencyTables, ...spendingLimitTables, ...workflowAdmissionTables, ...keyTables })
`;

const AUTH_CONFIG_TS = `import { organizationAuthConfig } from "jive-abstract-organization/app/auth-config.js"
import { connectors, organization } from "./installed"

export default organizationAuthConfig({ organization, installed: connectors })
`;

const INSTALLED_WORKFLOWS_TS = `import type { Workflow } from "@jive-sh/workflow-platform"

export const workflows: ReadonlyArray<Workflow.WorkflowDefinition<any, any>> = []
`;

const CONNECTORS_TS = `import { componentsGeneric } from "convex/server"
import { connectorFunctions } from "jive-abstract-organization/app/index.js"
import { connectors, organization } from "./installed"

export const {
  connections,
  serverEnvironment,
  configurePasskeySigners,
  signPasskey,
  runDeploySetup,
  call,
  issue,
  allow,
  caller,
  connectFromVariable,
  sealForImport,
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
} = connectorFunctions({ organization, installed: connectors, components: componentsGeneric() })
`;

const DEPENDENCIES_TS = `import { componentsGeneric } from "convex/server"
import { dependencyFunctions } from "jive-abstract-organization/app/index.js"
import manifest from "../../package.json"
import { connectors, organization } from "./installed"

export const { add, additions, recordAddition, bindLockRun, readLockRun, clearLockRun, acceptLockResult } = dependencyFunctions({
  organization,
  connectors,
  components: componentsGeneric(),
  dependencies: manifest.dependencies,
  module: "dependencies",
})
`;

const HTTP_TS = `import { componentsGeneric, httpRouter } from "convex/server"
import { connectorFunctions, installCiHttp, lockCallback } from "jive-abstract-organization/app/index.js"
import { connectors, organization } from "./installed"

const http = httpRouter()
const functions = connectorFunctions({ organization, installed: connectors, components: componentsGeneric() })
installCiHttp(http, { organization, installed: connectors, operations: functions.ci, lockPreparation: lockCallback("dependencies") })
export default http
`;

const KEYS_TS = `import { keyFunctions } from "jive-abstract-organization/app/index.js"
import { organization } from "./organization"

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
} = keyFunctions({ organization })
`;

const WORKFLOWS_TS = `import { componentsGeneric } from "convex/server"
import { workflowFunctions } from "jive-abstract-organization/app/index.js"
import { connectors, organization, workflowNames } from "./installed"
import { workflows } from "./installedWorkflows"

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
  sweepSubWorkflowTasks,
  resourceOfRun,
  callResource,
} = workflowFunctions({ workflowNames, workflows, components: componentsGeneric(), connectors: { organization, installed: connectors } })
`;

const WORKFLOW_VIEW_TS = `import { componentsGeneric } from "convex/server"
import { workflowViewFunctions } from "jive-abstract-organization/app/index.js"
import { organization } from "./installed"
import { workflows } from "./installedWorkflows"

export const {
  list, workflow, activityRuntime, counts, tasksAt, stepStats, stepRuns, task,
  setBudgets, setRunLimit, spendingLimit, setSpendingLimit, workflowPause, setWorkflowPause,
} = workflowViewFunctions({ organization, workflows, components: componentsGeneric() })
`;

function renderPackageJson(organizationName: string, gitHost: StarterGitHostConnector): string {
  const dependencies: Record<string, string> = {
    "@effect/platform-bun": "4.1.7",
    "@jive-sh/workflow-platform": "^4.3.0",
    convex: "1.51.0",
    effect: "4.1.7",
    "jive-abstract-organization": STARTER_ABSTRACT_VERSION,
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
          "jive:cicd:get-config": "jive-organization cicd get-config",
          "jive:cicd:build": "jive-organization cicd build",
          "jive:cicd:audit": "jive-organization cicd audit",
          "jive:cicd:deploy:plan": "jive-organization cicd deploy-plan",
          "jive:cicd:upload-artifacts": "jive-organization cicd upload-artifacts",
          "jive:cicd:deploy": "jive-organization cicd deploy",
          typecheck: "tsc --noEmit -p tsconfig.json",
          test: "bun test test",
        },
        jive: {
          cicd: {
            deploy: {
              verb: "Deploy to",
              branches: {
                main: ["Production"],
              },
              previews: false,
              sequentially: true,
            },
            runsOnPullRequests: true,
            runsOn: "ubuntu-latest",
            requiredSecrets: [],
          },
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
  return `import { ${gitHost.identityExport} } from "${gitHost.packageName}"
import type { InstalledConnector } from "jive-abstract-organization/app/index.js"

export { organization } from "./organization"

export const workflowNames: ReadonlyArray<string> = []

export const connectors: ReadonlyArray<InstalledConnector> = [
  { mount: "${gitHost.mount}", identity: ${gitHost.identityExport}, requestedResources: true },
]
`;
}

function renderConvexConfigTs(gitHost: StarterGitHostConnector): string {
  const envEntries = Object.entries(gitHost.configEnv)
    .map(([key, value]) => `${key}: ${JSON.stringify(value)}`)
    .join(", ");
  const componentSpec = envEntries.length > 0 ? `{ component: ${gitHost.mount}, env: { ${envEntries} } }` : `{ component: ${gitHost.mount} }`;
  return `import { defineApp } from "convex/server"
import workflowPlatform from "@jive-sh/workflow-platform/component/convex.config.js"
import ${gitHost.mount} from "${gitHost.packageName}/convex.config.js"
import { connectorAppEnv, installConnectors, installWorkflows } from "jive-abstract-organization/app/index.js"
import { connectors, workflowNames } from "./installed"

const app = defineApp({ env: connectorAppEnv })
installWorkflows({ app, component: workflowPlatform, workflowNames })
installConnectors({ app, installed: connectors, components: {
  ${gitHost.mount}: ${componentSpec},
} })

export default app
`;
}

function renderReadme(organizationName: string, gitHost: StarterGitHostConnector): string {
  return `# ${organizationName}

The organization \`${organizationName}\` on Jive: its Convex server, initialized from
[jive-abstract-organization](https://github.com/jive-sh/jive-abstract-organization) with \`${gitHost.packageName}\`
preinstalled under mount \`${gitHost.mount}\`.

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
    { path: "src/convex/installed.ts", content: renderInstalledTs(gitHost) },
    { path: "src/convex/installedWorkflows.ts", content: INSTALLED_WORKFLOWS_TS },
    { path: "src/convex/convex.config.ts", content: renderConvexConfigTs(gitHost) },
    { path: "src/convex/schema.ts", content: SCHEMA_TS },
    { path: "src/convex/auth.config.ts", content: AUTH_CONFIG_TS },
    { path: "src/convex/connectors.ts", content: CONNECTORS_TS },
    { path: "src/convex/dependencies.ts", content: DEPENDENCIES_TS },
    { path: "src/convex/http.ts", content: HTTP_TS },
    { path: "src/convex/keys.ts", content: KEYS_TS },
    { path: "src/convex/workflows.ts", content: WORKFLOWS_TS },
    { path: "src/convex/workflowView.ts", content: WORKFLOW_VIEW_TS },
  ];
}
