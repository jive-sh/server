/**
 * Renders the starter `jive-abstract-organization` package files committed to an organization's deploying
 * repository when created through `organizations:create` with a pending `git-host` connector.
 *
 * Preinstalls Convex (`backendHostConvex`) and the chosen `git-host` connector in `package.json` and declarative
 * `src/index.ts` (zero `src/convex/` boilerplate and zero `convex.json`). During CI, `jive-organization cicd build`
 * compiles `src/index.ts` into `dist/convex/` with `organizationDefinition`, `teams`, `sessionSync`,
 * `pendingGitHostHandoffTarget`, and `importPendingHandoff` so the first CI deploy boots the organization server
 * ready to claim and import the sealed handoff connection, connect its own Convex deployment, and receive
 * push-synced sessions.
 */

export const STARTER_ABSTRACT_VERSION = "0.87.0";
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

const TSCONFIG_JSON = `{
  "extends": "jive-abstract-organization/tsconfig.package.json"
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

function renderIndexTs(gitHost: StarterGitHostConnector): string {
  const envEntries = Object.entries(gitHost.configEnv)
    .map(([key, value]) => `${key}: ${JSON.stringify(value)}`)
    .join(", ");
  const envLine = envEntries.length > 0 ? `  componentEnv: { ${envEntries} },\n` : "";
  return `import { CONNECTOR_SPEC_DEFAULTS, ORGANIZATION_DEFAULTS, connector, createOrganization } from "jive-abstract-organization";
import { convexIdentity } from "jive-connector-convex";
import { ${gitHost.identityExport} } from "${gitHost.packageName}";
import manifest from "../package.json";

export const ${CONVEX_SELF_MOUNT} = connector({
  ...CONNECTOR_SPEC_DEFAULTS,
  mount: "${CONVEX_SELF_MOUNT}",
  identity: convexIdentity,
});

export const ${gitHost.mount} = connector({
  ...CONNECTOR_SPEC_DEFAULTS,
  mount: "${gitHost.mount}",
  identity: ${gitHost.identityExport},
${envLine}});

export const organizationDefinition = createOrganization({
  ...ORGANIZATION_DEFAULTS,
  name: manifest.jive.organization.name,
  connectors: [${CONVEX_SELF_MOUNT}, ${gitHost.mount}],
});

export default organizationDefinition;
`;
}

function renderReadme(organizationName: string, gitHost: StarterGitHostConnector): string {
  return `# ${organizationName}

The organization \`${organizationName}\` on Jive: declared in \`src/index.ts\` with
[jive-abstract-organization](https://github.com/jive-sh/jive-abstract-organization), preinstalling
\`${gitHost.packageName}\` under mount \`${gitHost.mount}\` and \`jive-connector-convex\` under \`${CONVEX_SELF_MOUNT}\`.

\`jive-organization cicd build\` compiles \`src/index.ts\` into the deployable Convex app under \`dist/convex/\`.
Push to \`main\` to run \`.github/workflows/pipeline.yml\` and deploy this organization's server.
`;
}

export function starterOrganizationFiles(input: { readonly organizationName: string; readonly gitHost: StarterGitHostConnector }): ReadonlyArray<StarterFile> {
  const { organizationName, gitHost } = input;
  return [
    { path: "package.json", content: renderPackageJson(organizationName, gitHost) },
    { path: "tsconfig.json", content: TSCONFIG_JSON },
    { path: ".gitignore", content: GITIGNORE },
    { path: "README.md", content: renderReadme(organizationName, gitHost) },
    { path: ".github/workflows/pipeline.yml", content: PIPELINE_YML },
    { path: "src/index.ts", content: renderIndexTs(gitHost) },
  ];
}
