const programsById: Record<string, string[]> = {
  "fixture-signin-typical": ["systemd", "synthetic-worker"],
  "fixture-signin-long": [
    "systemd",
    "synthetic-render-integration-supervisor",
    "synthetic-notification-verification-worker-with-long-executable-name"
  ],
  "fixture-signin-empty": [],
};
export const requests = Object.fromEntries(Object.entries(programsById).map(([id, programs]) => [id, {
  status: "pending", callers: programs.length ? [{programs}] : [],
  machine: {name: "Fixture workstation", keyName: "sample-blue-key", trusted: false},
  jiveVersion: "0.29.0", location: {city: "Example City", countryCode: "CA", latitude: 0, longitude: 0},
  ipAddress: "192.0.2.7", requestedAt: Date.UTC(2026, 11, 11, 14)
}]));
