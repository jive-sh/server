import { convexIdentity } from "jive-connector-convex";
import { digitalOceanIdentity } from "jive-connector-digitalocean";
import { cloudflareIdentity } from "jive-connector-cloudflare";
import { githubIdentity } from "jive-connector-github";
import { npmIdentity } from "jive-connector-npm";
import { jiraIdentity } from "jive-connector-jira";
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
  taskBoardJira: jiraIdentity,
} satisfies Record<keyof typeof installedConnectors, ConnectorIdentity>;
