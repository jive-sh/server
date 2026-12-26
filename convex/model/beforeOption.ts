import { Option } from "effect";
import type { Doc, Id } from "../_generated/dataModel";
import type { DatabaseReader, DatabaseWriter, MutationCtx } from "../_generated/server";
import * as approvalDevices from "./approvalDevices";
import * as billing from "./billing";
import * as connectorOAuth from "./connectorOAuth";
import * as connectors from "./connectors";
import * as connectorSignInDrivers from "./connectorSignInDrivers";
import * as convexManagementApi from "./convexManagementApi";
import type { ConvexServer } from "./convexServers";
import * as deployTarget from "./deployTarget";
import * as deviceEvents from "./deviceEvents";
import * as feedback from "./feedback";
import type { FeedbackSection } from "./feedbackValues";
import * as ipLocation from "./ipLocation";
import * as linkedDevices from "./linkedDevices";
import * as memberOrganization from "./memberOrganization";
import * as organizationAccessToken from "./organizationAccessToken";
import * as organizationMembership from "./organizationMembership";
import * as organizationOwner from "./organizationOwner";
import * as organizationSnapshot from "./organizationSnapshot";
import * as pipelineSessions from "./pipelineSessions";
import * as requiredResources from "./requiredResources";
import * as resourceKinds from "./resourceKinds";
import * as sealing from "./sealing";
import * as sessionAdmins from "./sessionAdmins";
import * as sessions from "./sessions";
import * as signInRequests from "./signInRequests";
import * as usernames from "./usernames";
import * as workerGrants from "./workerGrants";
import * as workerSigningKey from "./workerSigningKey";

/**
 * The model's calls as they were before they took and answered an `Option`, for the functions still written with null and
 * undefined. A call goes when the last file that imports it is converted, and this file with the last call.
 */

type Session = Doc<"sessions">;
type Device = Doc<"linkedDevices">;

// Sessions, accounts and organizations
export const resolveSession = async (db: DatabaseReader, token: string): Promise<Session | null> => Option.getOrNull(await sessions.liveSession(db, token));
export const resolveAndExtendSession = async (db: DatabaseWriter, token: string): Promise<Session | null> => Option.getOrNull(await sessions.extendedSession(db, token));
export const addPasskeyPermission = (session: Pick<Session, "addsPasskey">, now: number): Session["addsPasskey"] => Option.getOrUndefined(sessions.permissionToAddPasskey(session, now));
export const latestPasskeyProviderReport = (live: ReadonlyArray<Session>): { readonly enabled: boolean; readonly updatedAt?: number } | undefined =>
  Option.getOrUndefined(Option.map(sessions.newestPasskeyProviderReport(live), ({ enabled, maybeUpdatedAt }) =>
    ({ enabled, ...(Option.isNone(maybeUpdatedAt) ? {} : { updatedAt: maybeUpdatedAt.value }) })));
export const accountOfSession = async (db: DatabaseReader, token: string): Promise<Doc<"accounts"> | null> => Option.getOrNull(await organizationOwner.signedInAccount(db, token));
export const accountShownAs = async (db: DatabaseReader, name: string): Promise<Doc<"accounts"> | null> => Option.getOrNull(await usernames.accountShowing(db, name));
export const membershipOf = async (db: DatabaseReader, organizationId: Id<"organizations">, accountId: Id<"accounts">): Promise<Doc<"organizationMemberships"> | null> =>
  Option.getOrNull(await organizationMembership.membershipIn(db, organizationId, accountId));
export const memberOf = (db: DatabaseReader, input: { readonly session: Session | null; readonly name: string }) =>
  memberOrganization.memberOf(db, { maybeSession: Option.fromNullOr(input.session), name: input.name });
export const managedRefusalFor = async (db: DatabaseReader, input: { readonly account: Doc<"accounts">; readonly name: string }): Promise<string | null> =>
  Option.getOrNull(await billing.refusalOfManagedCreation(db, input));
export const resolvePipelineSession = async (db: DatabaseReader, token: string): Promise<pipelineSessions.PipelineSession | null> =>
  Option.getOrNull(await pipelineSessions.livePipelineSession(db, token));
export const sameSnapshotTarget = (server: ConvexServer | undefined, target: { url: string; team: number }): boolean =>
  organizationSnapshot.isTargetOf(Option.fromUndefinedOr(server), target);
export const workerGrantAuthority = async (db: DatabaseReader, input: Parameters<typeof workerGrants.grantableWorkerAuthority>[1]): Promise<workerGrants.WorkerGrantAuthority | null> =>
  Option.getOrNull(await workerGrants.grantableWorkerAuthority(db, input));
export const deployTargetOf = (input: {
  readonly organization: Doc<"organizations"> | null;
  readonly repository: Doc<"codeRepositories"> | null;
  readonly boundRepository: Doc<"codeRepositories"> | null;
  readonly chosenAsRequired: boolean;
}) => deployTarget.deployTargetOf({
  maybeOrganization: Option.fromNullOr(input.organization),
  maybeRepository: Option.fromNullOr(input.repository),
  maybeBoundRepository: Option.fromNullOr(input.boundRepository),
  chosenAsRequired: input.chosenAsRequired,
});
export const requiredResourceNamed = (name: string) => Option.getOrUndefined(requiredResources.requiredResourceWithName(name));

// Devices and sign-in requests
export const sessionDevice = async (db: DatabaseReader, session: Session): Promise<Device | null> => Option.getOrNull(await sessionAdmins.deviceOfSession(db, session));
export const nameOf = (device: Device): string | undefined => Option.getOrUndefined(linkedDevices.shownNameOf(device));
export const deviceWithKey = async (db: DatabaseReader, input: { readonly accountId: Id<"accounts">; readonly publicKey: string }): Promise<Device | null> =>
  Option.getOrNull(await linkedDevices.computerWithKey(db, input));
export const deviceWithSecret = async (db: DatabaseReader, input: { readonly accountId: Id<"accounts">; readonly secretHash: string }): Promise<Device | null> =>
  Option.getOrNull(await linkedDevices.deviceHoldingSecret(db, input));
export const lastActiveOf = async (db: DatabaseReader, device: Device): Promise<number | undefined> => Option.getOrUndefined(await linkedDevices.lastUseOf(db, device));
export const signedOutSince = (device: Device | null, at: number): boolean => device !== null && linkedDevices.signedOutSince(device, at);
export const isHeldByAnother = (db: DatabaseReader, input: { readonly approval: Doc<"approvalDevices">; readonly deviceId: Id<"linkedDevices"> }): Promise<boolean> =>
  approvalDevices.isHeldByAnother(db, { approval: input.approval, maybeDeviceId: Option.some(input.deviceId) });
export const eventsOf = (db: DatabaseReader, input: { readonly accountId: Id<"accounts">; readonly deviceId: Id<"linkedDevices">; readonly outcome: Doc<"deviceEvents">["outcome"] }) =>
  deviceEvents.eventsOf(db, { accountId: input.accountId, maybeDeviceId: Option.some(input.deviceId), outcome: input.outcome });
export const eventOfRequest = async (db: DatabaseReader, input: { readonly requestId: Id<"signInRequests">; readonly accountId: Id<"accounts"> }): Promise<Doc<"deviceEvents"> | null> =>
  Option.getOrNull(await deviceEvents.entryOfRequest(db, input));
export const changeEvent = (db: DatabaseWriter, input: { readonly event: Doc<"deviceEvents">; readonly change: Partial<Omit<Doc<"deviceEvents">, "_id" | "_creationTime">> }): Promise<void> =>
  deviceEvents.changeEvent(db, { ...input.event, ...input.change });
export const jiveVersionOf = (request: Doc<"signInRequests">): string | undefined => Option.getOrUndefined(signInRequests.shownJiveVersionOf(request));
type RequestMachine = NonNullable<Doc<"signInRequests">["machine"]>;
export const describeMachine = (db: DatabaseReader, input: { readonly accountId: Id<"accounts"> | undefined; readonly machine: RequestMachine }) =>
  signInRequests.describeMachine(db, { maybeAccountId: Option.fromUndefinedOr(input.accountId), machine: input.machine });
export const signInRequestNotification = (request: Doc<"signInRequests"> | null, machine: Awaited<ReturnType<typeof describeMachine>> | undefined) =>
  signInRequests.signInRequestNotification({ maybeRequest: Option.fromNullOr(request), maybeMachine: Option.fromUndefinedOr(machine) });
export const approveSignInRequest = (ctx: MutationCtx, { approvalLinkHash, maybeTrustedMachineName, ...input }: {
  readonly requestId: string;
  readonly approvalLinkHash?: string;
  readonly accountId: Id<"accounts">;
  readonly passkeyId: Id<"passkeys">;
  readonly sessionId: Id<"sessions">;
  readonly maybeTrustedMachineName: string | undefined;
}): Promise<void> => signInRequests.approveSignInRequest(ctx, {
  ...input, maybeApprovalLinkHash: Option.fromUndefinedOr(approvalLinkHash), maybeTrustedMachineName: Option.fromUndefinedOr(maybeTrustedMachineName),
});
export const coarseLocationOf = async (ipAddress: string): Promise<ipLocation.CoarseLocation | undefined> => Option.getOrUndefined(await ipLocation.placeOfAddress(ipAddress));

// Keys and tokens
export const parseConnectionKey = (value: string | undefined) => sealing.parseConnectionKey(Option.fromUndefinedOr(value));
export const signWorkerToken = ({ activeKey, ...input }: Omit<Parameters<typeof workerSigningKey.signWorkerToken>[0], "maybeActiveKey"> & { readonly activeKey: workerSigningKey.WorkerSigningKey | null }) =>
  workerSigningKey.signWorkerToken({ ...input, maybeActiveKey: Option.fromNullOr(activeKey) });
export const signOrganizationAccessToken = ({ device, ...input }: Omit<Parameters<typeof organizationAccessToken.signOrganizationAccessToken>[0], "maybeDevice"> & {
  readonly device?: { readonly id: string; readonly name: string; readonly publicKey: string };
}) => organizationAccessToken.signOrganizationAccessToken({ ...input, maybeDevice: Option.fromUndefinedOr(device) });

// Provisioning, Convex's API and connectors
export const resourceKindNamed = (kind: string): resourceKinds.ResourceKind | undefined => Option.getOrUndefined(resourceKinds.provisionableKind(kind));
export const connectorForVariable = (variable: string): connectors.Connector | undefined => Option.getOrUndefined(connectors.connectorProviding(variable));
export const findProject = async (api: convexManagementApi.ManagementApi, input: { readonly team: number; readonly slug: string }): Promise<convexManagementApi.ConvexProject | undefined> =>
  Option.getOrUndefined(await convexManagementApi.projectWithSlug(api, input));
export const findProductionDeployment = async (api: convexManagementApi.ManagementApi, input: { readonly project: convexManagementApi.ConvexProject; readonly reference: string }): Promise<convexManagementApi.ConvexCloudDeployment | undefined> =>
  Option.getOrUndefined(await convexManagementApi.productionDeploymentOf(api, { project: input.project, maybeUrl: Option.none(), maybeReference: Option.some(input.reference) }));
export const driverFor = (system: string) => Option.getOrNull(connectorSignInDrivers.installedDriver(system));
export const callbackParameters = (url: URL): { state: string; code?: string } | null =>
  Option.getOrNull(Option.map(connectorOAuth.oauthCallbackOf(url), ({ state, maybeCode }) => ({ state, ...(Option.isNone(maybeCode) ? {} : { code: maybeCode.value }) })));

// Feedback
export const allowsPackage = (section: FeedbackSection, packageName: string | null | undefined): void => feedback.allowsPackage(section, Option.fromNullishOr(packageName));
export const requirePublicPackage = (packageName: string, registry: string | undefined): Promise<void> => feedback.requirePublicPackage(packageName, Option.fromUndefinedOr(registry));
