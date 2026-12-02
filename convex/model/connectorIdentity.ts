import { githubIdentity } from "jive-connector-git-host-github";
import { npmIdentity } from "jive-connector-package-registry-npm";
import type { installedConnectors } from "./installedConnectors";

interface ConnectorIdentity {
  readonly system: string;
  readonly name: string;
  readonly connectHosts: ReadonlyArray<"app" | "extension">;
}

export const connectorIdentity = {
  gitHostGithub: githubIdentity,
  packageRegistryNpm: npmIdentity,
  npmConnector: npmIdentity,
} satisfies Record<keyof typeof installedConnectors, ConnectorIdentity>;
