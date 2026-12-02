import { defineApp } from "convex/server";
import { v } from "convex/values";
import backendHostConvex from "jive-connector-backend-host-convex/convex.config.js";
import domainHostCloudflare from "jive-connector-domain-host-cloudflare/convex.config.js";
import gitHostGithub from "jive-connector-git-host-github/convex.config.js";
import npmConnector from "jive-connector-package-registry-npm/convex.config.js";
import taskBoardJira from "jive-connector-task-board-jira/convex.config.js";
import accountKeys from "./components/accountKeys/convex.config.js";

const app = defineApp({
  env: {
    // Unset, the npm connector acts on https://registry.npmjs.org; tests point it at a fake registry.
    NPM_REGISTRY_URL: v.optional(v.string()),
    // Unset, sealing fails closed. Optional so a push succeeds before the deployment has a key.
    CONNECTION_KEY: v.optional(v.string()),
  },
});
app.use(npmConnector, { name: "packageRegistryNpm", env: { NPM_REGISTRY_URL: app.env.NPM_REGISTRY_URL, CONNECTION_KEY: app.env.CONNECTION_KEY } });
// Keep the side-by-side mount while the provisioning switch settles.
app.use(npmConnector, { name: "npmConnector", env: { NPM_REGISTRY_URL: app.env.NPM_REGISTRY_URL, CONNECTION_KEY: app.env.CONNECTION_KEY } });
app.use(gitHostGithub, { name: "gitHostGithub", env: { CONNECTION_KEY: app.env.CONNECTION_KEY, REQUIRE_ACCOUNT_ACTIVATION: "true" } });
app.use(taskBoardJira, { name: "taskBoardJira", env: { CONNECTION_KEY: app.env.CONNECTION_KEY, REQUIRE_ACCOUNT_ACTIVATION: "true" } });
app.use(backendHostConvex, { name: "backendHostConvex", env: { CONNECTION_KEY: app.env.CONNECTION_KEY } });
app.use(domainHostCloudflare, { name: "domainHostCloudflare", env: { CONNECTION_KEY: app.env.CONNECTION_KEY } });
app.use(accountKeys, { env: { CONNECTION_KEY: app.env.CONNECTION_KEY } });

export default app;
