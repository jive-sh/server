import { Option } from "effect";
import type { Id } from "../_generated/dataModel";
import type { DatabaseReader } from "../_generated/server";
import { managedServerOf } from "./convexServers";
import { linkedComputerOf } from "./linkedDevices";
import { isOwnerOf, organizationNamed } from "./organizationMembership";
import { OPEN_SIGNATURE_WINDOW_MS, verifyMachineSignature } from "./machineKeys";
import { liveSession } from "./sessions";

export const workerRequestMessage = (input: {
  readonly organization: string;
  readonly purpose: "work" | "intake";
  readonly signedAt: number;
  readonly sessionHash: string;
}) => ["jive-worker-token", input.organization, input.purpose, input.signedAt, input.sessionHash].join("\n");

export interface WorkerGrantAuthority {
  readonly organizationId: Id<"organizations">;
  readonly deployment: string;
  readonly account: Id<"accounts">;
  readonly device: Id<"linkedDevices">;
  readonly deviceName: string;
  readonly sessionExpiresAt: number;
}

/** What the caller may be granted, resolved from current records before reaching the key component; none when it may be granted nothing. */
export async function grantableWorkerAuthority(
  db: DatabaseReader,
  input: {
    readonly organization: "jive-sh";
    readonly purpose: "work" | "intake";
    readonly sessionToken: string;
    readonly signedAt: number;
    readonly signature: string;
  },
): Promise<Option.Option<WorkerGrantAuthority>> {
  if (!Number.isSafeInteger(input.signedAt) || Math.abs(Date.now() - input.signedAt) > OPEN_SIGNATURE_WINDOW_MS) return Option.none();
  const maybeSession = await liveSession(db, input.sessionToken);
  if (Option.isNone(maybeSession)) return Option.none();
  const session = maybeSession.value;
  const maybeComputer = await linkedComputerOf(db, session);
  if (Option.isNone(maybeComputer)) return Option.none();
  const computer = maybeComputer.value;
  const maybeOrganization = await organizationNamed(db, input.organization);
  if (Option.isNone(maybeOrganization)) return Option.none();
  const organization = maybeOrganization.value;
  const maybeServer = managedServerOf(Option.fromUndefinedOr(organization.convexServer));
  if (Option.isNone(maybeServer)) return Option.none();
  const deployment = maybeServer.value.url;
  if (!/^https:\/\/[a-z0-9-]+\.convex\.cloud$/.test(deployment)) return Option.none();
  if (!(await isOwnerOf(db, organization._id, session.accountId))) return Option.none();
  const message = workerRequestMessage({ ...input, sessionHash: session.tokenHash });
  if (!(await verifyMachineSignature({ publicKey: computer.publicKey, message, signature: input.signature }))) return Option.none();
  return Option.some({
    organizationId: organization._id,
    deployment,
    account: session.accountId,
    device: computer.id,
    deviceName: computer.name,
    sessionExpiresAt: session.expiresAt,
  });
}
