import { Option } from "effect";
import type { Id } from "../_generated/dataModel";
import type { DatabaseReader } from "../_generated/server";
import { documentOf } from "./documents";
import { shownNameOf, signedOutSince } from "./linkedDevices";
import { isOwnerOf, organizationNamed } from "./organizationMembership";
import { OPEN_SIGNATURE_WINDOW_MS, verifyMachineSignature } from "./machineKeys";
import { liveSession } from "./sessions";

export const workerRequestMessage = (input: { readonly organization: string; readonly purpose: "work" | "intake"; readonly signedAt: number; readonly sessionHash: string }) =>
  ["jive-worker-token", input.organization, input.purpose, input.signedAt, input.sessionHash].join("\n");

export interface WorkerGrantAuthority {
  readonly organizationId: Id<"organizations">;
  readonly deployment: string;
  readonly account: Id<"accounts">;
  readonly device: Id<"linkedDevices">;
  readonly deviceName: string;
  readonly sessionExpiresAt: number;
}

/** What the caller may be granted, resolved from current records before reaching the key component; none when it may be granted nothing. */
export async function grantableWorkerAuthority(db: DatabaseReader, input: {
  readonly organization: "jive-sh";
  readonly purpose: "work" | "intake";
  readonly sessionToken: string;
  readonly signedAt: number;
  readonly signature: string;
}): Promise<Option.Option<WorkerGrantAuthority>> {
  if (!Number.isSafeInteger(input.signedAt) || Math.abs(Date.now() - input.signedAt) > OPEN_SIGNATURE_WINDOW_MS) return Option.none();
  const maybeSession = await liveSession(db, input.sessionToken);
  if (Option.isNone(maybeSession)) return Option.none();
  const session = maybeSession.value;
  const maybeDevice = await documentOf(db, Option.fromUndefinedOr(session.deviceId));
  if (Option.isNone(maybeDevice)) return Option.none();
  const device = maybeDevice.value;
  const maybePublicKey = Option.fromUndefinedOr(device.publicKey);
  if (device.kind !== "computer" || device.accountId !== session.accountId || Option.isNone(maybePublicKey) || signedOutSince(device, session.createdAt)) return Option.none();
  const maybeOrganization = await organizationNamed(db, input.organization);
  if (Option.isNone(maybeOrganization)) return Option.none();
  const organization = maybeOrganization.value;
  const maybeServer = Option.filter(Option.fromUndefinedOr(organization.convexServer), ({ hosting }) => hosting === "managed");
  if (Option.isNone(maybeServer)) return Option.none();
  const deployment = maybeServer.value.url;
  if (!/^https:\/\/[a-z0-9-]+\.convex\.cloud$/.test(deployment)) return Option.none();
  if (!await isOwnerOf(db, organization._id, session.accountId)) return Option.none();
  const message = workerRequestMessage({ ...input, sessionHash: session.tokenHash });
  if (!await verifyMachineSignature({ publicKey: maybePublicKey.value, message, signature: input.signature })) return Option.none();
  return Option.some({
    organizationId: organization._id, deployment, account: session.accountId, device: device._id,
    deviceName: Option.getOrElse(shownNameOf(device), () => "Computer"), sessionExpiresAt: session.expiresAt,
  });
}
