import { defineApp } from "convex/server";
import { v } from "convex/values";
import gitHostGithub from "jive-connector-git-host-github/convex.config.js";
import npmConnector from "jive-connector-package-registry-npm/convex.config.js";
import packageRegistryNpm from "jive-resource-connector-package-registry-npm/convex.config.js";
import accountKeys from "./components/accountKeys/convex.config.js";

const app = defineApp({
  env: {
    // Unset, the npm connector acts on https://registry.npmjs.org; tests point it at a fake registry.
    NPM_REGISTRY_URL: v.optional(v.string()),
    // Unset, sealing fails closed. Optional so a push succeeds before the deployment has a key.
    CONNECTION_KEY: v.optional(v.string()),
  },
});
app.use(packageRegistryNpm, { env: { NPM_REGISTRY_URL: app.env.NPM_REGISTRY_URL } });
// The connector that takes packageRegistryNpm's place. Nothing calls it yet: it holds no connection and no package.
app.use(npmConnector, { name: "npmConnector", env: { NPM_REGISTRY_URL: app.env.NPM_REGISTRY_URL, CONNECTION_KEY: app.env.CONNECTION_KEY } });
app.use(gitHostGithub, { env: { CONNECTION_KEY: app.env.CONNECTION_KEY } });
app.use(accountKeys, { env: { CONNECTION_KEY: app.env.CONNECTION_KEY } });

export default app;
