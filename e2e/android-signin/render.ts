import { strictEqual } from "node:assert";
import { signInRequestNotification } from "../../convex/model/signInRequests";
const requests = new Map();
for (const key of ["typical", "long", "empty"]) {
  const executableNames: string[] = await Bun.file("caller-" + key + ".json").json();
  const machine = { name: "Fixture workstation", osName: "Fixture workstation", keyStorage: "file", trusted: false, keyName: "sample-blue-key" };
  const id = "fixture-signin-" + key;
  const legacy = key === "empty";
  const request = { _creationTime: Date.now(), callers: [{ programs: ["legacy --token FAKE_FIXTURE"], ...(legacy ? {} : { executableNames }) }], jiveVersion: legacy ? "0.19.0" : "0.29.1", machine, location: { city: "Example City", countryCode: "CA" }, ipAddress: "192.0.2.7" };
  const message = { ...signInRequestNotification(request as Parameters<typeof signInRequestNotification>[0], machine), data: { kind: "signInRequest", requestId: id }, channelId: "sign-in-requests", priority: "high", ttl: 600 };
  strictEqual(message.body, [
    "jive version: " + request.jiveVersion,
    "device: Fixture workstation",
    "location: Example City",
    "asked by: " + (executableNames.join(" › ") || "unknown"),
  ].join("\n"));
  requests.set(message.data.requestId, { ...request, status: "pending", requestedAt: request._creationTime, callers: [{ programs: executableNames }] });
  await Bun.write("fixture-" + key + ".json", JSON.stringify(message, null, 2));
}
await Bun.write("requests.json", JSON.stringify(Object.fromEntries(requests)));
