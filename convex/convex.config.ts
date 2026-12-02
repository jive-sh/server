import { defineApp } from "convex/server";
import { v } from "convex/values";
import backendHostConvex from "jive-connector-backend-host-convex/convex.config.js";
import computeDigitalOcean from "jive-connector-compute-digitalocean/convex.config.js";
import domainHostCloudflare from "jive-connector-domain-host-cloudflare/convex.config.js";
import gitHostGithub from "jive-connector-git-host-github/convex.config.js";
import npmConnector from "jive-connector-package-registry-npm/convex.config.js";
import staticSiteHostGithubPages from "jive-connector-static-site-host-github-pages/convex.config.js";
import taskBoardJira from "jive-connector-task-board-jira/convex.config.js";
import accountKeys from "./components/accountKeys/convex.config.js";

const app = defineApp({
  env: {
    // Unset, the npm connector acts on https://registry.npmjs.org; tests point it at a fake registry.
    NPM_REGISTRY_URL: v.optional(v.string()),
    // Unset, sealing fails closed. Optional so a push succeeds before the deployment has a key.
    CONNECTION_KEY: v.optional(v.string()),
    CONVEX_OAUTH_CLIENT_ID: v.optional(v.string()),
    CONVEX_OAUTH_CLIENT_SECRET: v.optional(v.string()),
    CONVEX_OAUTH_REDIRECT_URI: v.optional(v.string()),
    JIRA_OAUTH_CLIENT_ID: v.optional(v.string()),
    JIRA_OAUTH_CLIENT_SECRET: v.optional(v.string()),
    JIRA_OAUTH_REDIRECT_URI: v.optional(v.string()),
    WORKER_REPORT_URL: v.optional(v.string()),
  },
});
app.use(npmConnector, { name: "packageRegistryNpm", env: {
  NPM_REGISTRY_URL: app.env.NPM_REGISTRY_URL, CONNECTION_KEY: app.env.CONNECTION_KEY, REQUIRE_ACCOUNT_ACTIVATION: "true",
} });
// Keep the side-by-side mount while the provisioning switch settles.
app.use(npmConnector, { name: "npmConnector", env: { NPM_REGISTRY_URL: app.env.NPM_REGISTRY_URL, CONNECTION_KEY: app.env.CONNECTION_KEY } });
app.use(gitHostGithub, { name: "gitHostGithub", env: { CONNECTION_KEY: app.env.CONNECTION_KEY, REQUIRE_ACCOUNT_ACTIVATION: "true" } });
app.use(taskBoardJira, { name: "taskBoardJira", env: {
  CONNECTION_KEY: app.env.CONNECTION_KEY, REQUIRE_ACCOUNT_ACTIVATION: "true",
  JIRA_OAUTH_CLIENT_ID: app.env.JIRA_OAUTH_CLIENT_ID, JIRA_OAUTH_CLIENT_SECRET: app.env.JIRA_OAUTH_CLIENT_SECRET,
  JIRA_OAUTH_REDIRECT_URI: app.env.JIRA_OAUTH_REDIRECT_URI,
} });
app.use(staticSiteHostGithubPages, { name: "staticSiteHostGithubPages", env: { CONNECTION_KEY: app.env.CONNECTION_KEY, REQUIRE_ACCOUNT_ACTIVATION: "true" } });
app.use(backendHostConvex, { name: "backendHostConvex", env: {
  CONNECTION_KEY: app.env.CONNECTION_KEY,
  CONVEX_OAUTH_CLIENT_ID: app.env.CONVEX_OAUTH_CLIENT_ID, CONVEX_OAUTH_CLIENT_SECRET: app.env.CONVEX_OAUTH_CLIENT_SECRET,
  CONVEX_OAUTH_REDIRECT_URI: app.env.CONVEX_OAUTH_REDIRECT_URI,
} });
app.use(domainHostCloudflare, { name: "domainHostCloudflare", env: { CONNECTION_KEY: app.env.CONNECTION_KEY } });
app.use(computeDigitalOcean, { name: "computeDigitalOcean", env: {
  CONNECTION_KEY: app.env.CONNECTION_KEY, WORKER_REPORT_URL: app.env.WORKER_REPORT_URL,
} });
app.use(accountKeys, { env: { CONNECTION_KEY: app.env.CONNECTION_KEY } });

export default app;
