import { expect, test } from "bun:test";
import { Option } from "effect";
import { productionDeploymentOf } from "../convex/model/convexManagementApi";

test("managed lookup uses the exact recorded URL regardless of deployment order, and refuses ambiguity", async () => {
  const deployment = (name: string, reference = "production") => ({
    name,
    deploymentUrl: `https://${name}.convex.cloud`,
    kind: "cloud",
    deploymentType: "prod",
    reference,
  });
  const local = { kind: "local", name: "developer", deploymentType: "dev" };
  let listed: Array<object> = [deployment("extra", "latest"), local, deployment("canonical")];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json(listed) });
  try {
    const api = { url: server.url.origin, token: "fake" };
    const project = { id: 1, slug: "organization" };
    const url = "https://canonical.convex.cloud";
    const anyDeployment = { project, maybeUrl: Option.none(), maybeReference: Option.none() };
    const recorded = { ...anyDeployment, maybeUrl: Option.some(url) };
    expect(await productionDeploymentOf(api, recorded)).toEqual(Option.some({ name: "canonical", deploymentUrl: url }));
    listed.reverse();
    expect(await productionDeploymentOf(api, recorded)).toEqual(Option.some({ name: "canonical", deploymentUrl: url }));
    expect(await productionDeploymentOf(api, { ...anyDeployment, maybeUrl: Option.some("https://missing.convex.cloud") })).toEqual(Option.none());
    await expect(productionDeploymentOf(api, anyDeployment)).rejects.toThrow("ambiguous");
    listed.push(deployment("canonical"));
    await expect(productionDeploymentOf(api, recorded)).rejects.toThrow("ambiguous");
    listed = [local, deployment("extra", "latest")];
    await expect(productionDeploymentOf(api, { ...anyDeployment, maybeReference: Option.some("production") })).rejects.toThrow(
      "unexpected production deployment reference",
    );
  } finally {
    server.stop(true);
  }
});
