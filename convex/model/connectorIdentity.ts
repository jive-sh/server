import { convexIdentity } from "jive-connector-backend-host-convex";
import { digitalOceanIdentity } from "jive-connector-compute-digitalocean";
import { cloudflareIdentity } from "jive-connector-domain-host-cloudflare";
import { githubIdentity } from "jive-connector-git-host-github";
import { npmIdentity } from "jive-connector-package-registry-npm";
import { githubPagesIdentity } from "jive-connector-static-site-host-github-pages";
import { jiraIdentity } from "jive-connector-task-board-jira";
import type { installedConnectors } from "./installedConnectors";

interface ConnectorIdentity {
  readonly system: string;
  readonly name: string;
}

export const connectorIdentity = {
  backendHostConvex: convexIdentity,
  computeDigitalOcean: digitalOceanIdentity,
  domainHostCloudflare: cloudflareIdentity,
  gitHostGithub: githubIdentity,
  packageRegistryNpm: npmIdentity,
  npmConnector: npmIdentity,
  staticSiteHostGithubPages: githubPagesIdentity,
  taskBoardJira: jiraIdentity,
} satisfies Record<keyof typeof installedConnectors, ConnectorIdentity>;
