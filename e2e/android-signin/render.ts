import { signInRequestNotification } from "../../convex/model/signInRequests";
const cases = {
  typical: ["systemd", "synthetic-worker"],
  long: ["systemd", "synthetic-render-integration-supervisor", "synthetic-notification-verification-worker-with-long-executable-name"],
  empty: [],
};
for (const [key, executableNames] of Object.entries(cases)) {
  const machine = { name: "Fixture workstation", osName: "Fixture workstation", keyStorage: "file", trusted: false, keyName: "sample-blue-key" };
  const id = "fixture-signin-" + key;
  const request = { _creationTime: Date.UTC(2026, 11, 11, 14, 0), callers: [{ programs: ["legacy --token FAKE_FIXTURE"], executableNames }], jiveVersion: "0.29.0", machine, location: { city: "Example City", countryCode: "CA" }, ipAddress: "192.0.2.7" };
  const message = { ...signInRequestNotification(request as Parameters<typeof signInRequestNotification>[0], machine), data: { kind: "signInRequest", requestId: id }, channelId: "sign-in-requests", priority: "high", ttl: 600 };
  await Bun.write("fixture-" + key + ".json", JSON.stringify(message, null, 2));
}
