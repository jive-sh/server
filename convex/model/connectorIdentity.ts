import { convexIdentity } from "jive-connector-backend-host-convex";
import { cloudflareIdentity } from "jive-connector-domain-host-cloudflare";
import { githubIdentity } from "jive-connector-git-host-github";
import { npmIdentity } from "jive-connector-package-registry-npm";
import { jiraIdentity } from "jive-connector-task-board-jira";
import type { installedConnectors } from "./installedConnectors";

interface ConnectorIdentity {
  readonly system: string;
  readonly name: string;
  readonly connectHosts: ReadonlyArray<"app" | "extension">;
}

export const connectorIdentity = {
  backendHostConvex: convexIdentity,
  domainHostCloudflare: { ...cloudflareIdentity, connectHosts: [] },
  gitHostGithub: githubIdentity,
  packageRegistryNpm: npmIdentity,
  npmConnector: npmIdentity,
  taskBoardJira: jiraIdentity,
} satisfies Record<keyof typeof installedConnectors, ConnectorIdentity>;
