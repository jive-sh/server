import { expect, test } from "bun:test";
import { findProductionDeployment } from "../convex/model/convexManagementApi";

test("managed lookup uses the exact recorded URL regardless of deployment order, and refuses ambiguity", async () => {
  const deployment = (name: string, reference = "production") => ({ name, deploymentUrl: `https://${name}.convex.cloud`, kind: "cloud", deploymentType: "prod", reference });
  const local = { kind: "local", name: "developer", deploymentType: "dev" };
  let listed: Array<object> = [deployment("extra", "latest"), local, deployment("canonical")];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json(listed) });
  try {
    const api = { url: `http://127.0.0.1:${server.port}`, token: "fake" };
    const project = { id: 1, slug: "organization" };
    const url = "https://canonical.convex.cloud";
    expect(await findProductionDeployment(api, { project, url })).toEqual({ name: "canonical", deploymentUrl: url });
    listed.reverse();
    expect(await findProductionDeployment(api, { project, url })).toEqual({ name: "canonical", deploymentUrl: url });
    expect(await findProductionDeployment(api, { project, url: "https://missing.convex.cloud" })).toBeUndefined();
    await expect(findProductionDeployment(api, { project })).rejects.toThrow("ambiguous");
    listed.push(deployment("canonical"));
    await expect(findProductionDeployment(api, { project, url })).rejects.toThrow("ambiguous");
    listed = [local, deployment("extra", "latest")];
    await expect(findProductionDeployment(api, { project, reference: "production" })).rejects.toThrow("unexpected production deployment reference");
  } finally {
    server.stop(true);
  }
});
