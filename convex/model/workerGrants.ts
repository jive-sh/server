import type { DatabaseReader } from "../_generated/server";
import { membershipOf } from "./organizationMembership";
import { OPEN_SIGNATURE_WINDOW_MS, verifyMachineSignature } from "./machineKeys";
import { resolveSession } from "./sessions";

export const workerRequestMessage = (input: { readonly organization: string; readonly purpose: "work" | "intake"; readonly signedAt: number; readonly sessionHash: string }) =>
  ["jive-worker-token", input.organization, input.purpose, input.signedAt, input.sessionHash].join("\n");

/** Resolve all authorization from current records, before reaching the key component. */
export async function workerGrantAuthority(db: DatabaseReader, input: {
  readonly organization: "jive-sh";
  readonly purpose: "work" | "intake";
  readonly sessionToken: string;
  readonly signedAt: number;
  readonly signature: string;
}) {
  if (!Number.isSafeInteger(input.signedAt) || Math.abs(Date.now() - input.signedAt) > OPEN_SIGNATURE_WINDOW_MS) return null;
  const session = await resolveSession(db, input.sessionToken);
  if (session === null || session.deviceId === undefined) return null;
  const device = await db.get(session.deviceId);
  if (device === null || device.kind !== "computer" || device.accountId !== session.accountId || device.publicKey === undefined
    || (device.signedOutAt !== undefined && device.signedOutAt >= session.createdAt)) return null;
  const organization = await db.query("organizations").withIndex("by_name", (q) => q.eq("name", input.organization)).unique();
  if (organization === null || organization.convexServer?.hosting !== "managed") return null;
  const deployment = organization.convexServer.url;
  if (!/^https:\/\/[a-z0-9-]+\.convex\.cloud$/.test(deployment)) return null;
  if ((await membershipOf(db, organization._id, session.accountId))?.role !== "owner") return null;
  const message = workerRequestMessage({ ...input, sessionHash: session.tokenHash });
  if (!await verifyMachineSignature({ publicKey: device.publicKey, message, signature: input.signature })) return null;
  return {
    organizationId: organization._id, deployment, account: session.accountId, device: device._id,
    deviceName: device.nickname ?? device.osName ?? "Computer", sessionExpiresAt: session.expiresAt,
  };
}
