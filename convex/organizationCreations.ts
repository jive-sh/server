import { ConvexError, v, type Infer } from "convex/values";
import { Option } from "effect";
import { internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import { internalAction, internalMutation, type ActionCtx } from "./_generated/server";
import { organizationNamed } from "./model/organizationMembership";
import { organizationsOwnedBy, signedInAccount } from "./model/organizationOwner";
import { managedCreationOf, refusalOfManagedCreation, reservationOf } from "./model/billing";
import { deployingRepository, deployingRepositoryConflict, repositoryMatchesDeploying, validateDeployingRepository } from "./model/codeRepositories";
import { documentOf } from "./model/documents";
import { notSignedIn } from "./model/sessions";
import {
  jiveTeam,
  jiveTeamApi,
  JIVE_SERVER_PROJECT,
  managedServerOf,
  publicConvexServer,
  publicConvexServerOf,
  type ManagedConvexServer,
} from "./model/convexServers";
import {
  createProject,
  createProductionDeployment,
  productionDeploymentOf,
  projectWithSlug,
  teamOfToken,
  type ConvexProject,
  type ManagementApi,
} from "./model/convexManagementApi";
import { optionalField } from "./model/optionalField";

const projectRecord = v.object({ id: v.number(), slug: v.string(), team: v.number() });
const PRODUCTION_REFERENCE = "production";

const pendingReservation = v.object({
  status: v.literal("pending"),
  id: v.id("organizationCreations"),
  accountId: v.id("accounts"),
  project: v.optional(projectRecord),
  projectRequested: v.boolean(),
});

/**
 * Whether the organization's server still waits for the template it is created with: none was queued for this creation, no
 * repository deploys to it, and it is the server of the project this creation recorded.
 */
export function awaitsTemplate(input: { readonly reservation: Doc<"organizationCreations">; readonly server: ManagedConvexServer }): boolean {
  const { reservation, server } = input;
  return (
    !Option.contains(Option.fromUndefinedOr(reservation.bootstrapQueued), true) &&
    Option.isNone(Option.fromUndefinedOr(server.codeRepositoryId)) &&
    Option.exists(Option.fromUndefinedOr(reservation.project), ({ slug, team }) => slug === reservation.name && team === server.team)
  );
}

/** Reserve the name for this account before any action can claim an external write. */
export const reserve = internalMutation({
  args: { sessionToken: v.string(), name: v.string(), repository: v.optional(deployingRepository) },
  returns: v.union(v.object({ status: v.literal("ready"), server: publicConvexServer }), pendingReservation),
  handler: async (ctx, { sessionToken, name, ...asked }) => {
    const account = Option.getOrThrowWith(await signedInAccount(ctx.db, sessionToken), notSignedIn);
    const maybeRefusal = await refusalOfManagedCreation(ctx.db, { account, name });
    if (Option.isSome(maybeRefusal)) throw new ConvexError(maybeRefusal.value);
    const maybeRepository = Option.fromUndefinedOr(asked.repository);
    if (Option.isSome(maybeRepository)) {
      const maybeInvalid = validateDeployingRepository(maybeRepository.value);
      if (Option.isSome(maybeInvalid)) throw new ConvexError(maybeInvalid.value);
    }
    const maybeReservation = await reservationOf(ctx.db, name);
    const maybeOrganization = await organizationNamed(ctx.db, name);
    if (Option.exists(maybeReservation, ({ accountId }) => accountId !== account._id)) throw new ConvexError("This account may not create this organization.");
    if (Option.isSome(maybeOrganization)) {
      const organization = maybeOrganization.value;
      const owned = await organizationsOwnedBy(ctx.db, account._id);
      const isOwnCreation =
        Option.contains(Option.fromUndefinedOr(organization.createdByAccountId), account._id) && owned.some(({ _id }) => _id === organization._id);
      const maybeServer = managedServerOf(Option.fromUndefinedOr(organization.convexServer));
      if (Option.isNone(maybeReservation) || !isOwnCreation || Option.isNone(maybeServer))
        throw new ConvexError(`An organization named ${name} already exists.`);
      const [reservation, server] = [maybeReservation.value, maybeServer.value];
      if (Option.isSome(maybeRepository)) {
        const maybeBound = await documentOf(ctx.db, Option.fromUndefinedOr(server.codeRepositoryId));
        if (!Option.exists(maybeBound, (row) => repositoryMatchesDeploying(row, maybeRepository.value))) {
          throw new ConvexError(`An organization named ${name} already exists.`);
        }
        return { status: "ready" as const, server: publicConvexServerOf(server) };
      }
      if (Option.isNone(Option.fromUndefinedOr(organization.templateBootstrap)) && awaitsTemplate({ reservation, server })) {
        await ctx.db.patch(organization._id, { templateBootstrap: { status: "queued", url: server.url } });
        await ctx.db.patch(reservation._id, { bootstrapQueued: true });
        await ctx.scheduler.runAfter(0, internal.organizationBootstraps.run, { organizationId: organization._id });
      }
      return { status: "ready" as const, server: publicConvexServerOf(server) };
    }
    if (Option.isSome(maybeRepository)) {
      const maybeConflict = await deployingRepositoryConflict(ctx.db, { maybeOrganization: Option.none(), repository: maybeRepository.value });
      if (Option.isSome(maybeConflict)) throw new ConvexError(maybeConflict.value);
    }
    const id = Option.isSome(maybeReservation)
      ? maybeReservation.value._id
      : await ctx.db.insert("organizationCreations", { name, accountId: account._id, projectRequested: false, deploymentRequested: false });
    return {
      status: "pending" as const,
      id,
      accountId: account._id,
      ...optionalField(
        "project",
        Option.flatMapNullishOr(maybeReservation, (reservation) => reservation.project),
      ),
      projectRequested: Option.exists(maybeReservation, ({ projectRequested }) => projectRequested),
    };
  },
});

/** An external POST is allowed once per step. Keep the claim if its response is lost. */
export const claim = internalMutation({
  args: { id: v.id("organizationCreations"), sessionToken: v.string(), step: v.union(v.literal("project"), v.literal("deployment")) },
  returns: v.boolean(),
  handler: async (ctx, { id, sessionToken, step }) => {
    const account = Option.getOrThrowWith(await signedInAccount(ctx.db, sessionToken), notSignedIn);
    const maybeReservation = Option.filter(Option.fromNullOr(await ctx.db.get(id)), ({ accountId }) => accountId === account._id);
    const reservation = Option.getOrThrowWith(maybeReservation, notSignedIn);
    // The project claim is where Jive starts paying, so the gate decides there; the deployment finishes what it started.
    const isFinishing = step === "deployment" && reservation.projectRequested;
    if (!isFinishing && (await managedCreationOf(ctx.db, account)).status !== "allowed") throw notSignedIn();
    if (Option.isSome(await organizationNamed(ctx.db, reservation.name))) return false;
    if (step === "project") {
      if (reservation.projectRequested) return false;
      await ctx.db.patch(id, { projectRequested: true });
    } else {
      if (Option.isNone(Option.fromUndefinedOr(reservation.project)) || reservation.deploymentRequested) return false;
      await ctx.db.patch(id, { deploymentRequested: true });
    }
    return true;
  },
});

/** Record the response before another allocation. No credential is stored, and a revoked session cannot erase evidence. */
export const recordProject = internalMutation({
  args: { id: v.id("organizationCreations"), project: projectRecord },
  returns: v.null(),
  handler: async (ctx, { id, project }) => {
    const maybeReservation = Option.filter(Option.fromNullOr(await ctx.db.get(id)), ({ projectRequested, name }) => projectRequested && name === project.slug);
    const reservation = Option.getOrThrowWith(maybeReservation, () => new Error("The project does not belong to this reservation."));
    if (Option.exists(Option.fromUndefinedOr(reservation.project), (recorded) => recorded.id !== project.id || recorded.team !== project.team)) {
      throw new Error("The reservation already records another project.");
    }
    await ctx.db.patch(id, { project });
  },
});

/** One creation in progress: whose it is, and the project Jive's team holds or will hold for it. */
interface Creation {
  readonly sessionToken: string;
  readonly name: string;
  readonly team: number;
  readonly reserved: Infer<typeof pendingReservation>;
}

/** The project of a creation: the one it recorded, checked against Convex, or a new one, which only its first claim makes. */
async function projectFor(ctx: ActionCtx, api: ManagementApi, { sessionToken, name, team, reserved }: Creation): Promise<ConvexProject> {
  const find = () => projectWithSlug(api, { team, slug: name });
  const maybeRecorded = Option.fromUndefinedOr(reserved.project);
  if (Option.isSome(maybeRecorded)) {
    const recorded = maybeRecorded.value;
    return Option.getOrThrowWith(
      Option.filter(await find(), ({ id }) => recorded.team === team && id === recorded.id),
      () => new ConvexError("The reserved project could not be verified."),
    );
  }
  if (reserved.projectRequested) throw new ConvexError("Organization project allocation is in progress or its response is unknown.");
  if (Option.isSome(await find())) throw new ConvexError(`Jive's Convex team already has a project "${name}"; choose another name.`);
  if (!(await ctx.runMutation(internal.organizationCreations.claim, { id: reserved.id, sessionToken, step: "project" }))) {
    throw new ConvexError("Organization project allocation is already in progress.");
  }
  const project = await createProject(api, { team, slug: name });
  await ctx.runMutation(internal.organizationCreations.recordProject, { id: reserved.id, project: { ...project, team } });
  return project;
}

/** The production deployment of a creation's project, made when the project has none, which only its first claim does. */
async function deploymentFor(ctx: ActionCtx, api: ManagementApi, { sessionToken, reserved, project }: Creation & { readonly project: ConvexProject }) {
  const maybeExisting = await productionDeploymentOf(api, { project, maybeUrl: Option.none(), maybeReference: Option.some(PRODUCTION_REFERENCE) });
  if (Option.isSome(maybeExisting)) return maybeExisting.value;
  if (!(await ctx.runMutation(internal.organizationCreations.claim, { id: reserved.id, sessionToken, step: "deployment" }))) {
    throw new ConvexError("The reserved project's deployment is in progress or its response is unknown.");
  }
  return await createProductionDeployment(api, { project, region: "aws-us-east-1", reference: PRODUCTION_REFERENCE });
}

/** Allocation and recovery share the same fence; an unknown outcome never results in a second create request. */
export const managed = internalAction({
  args: { sessionToken: v.string(), name: v.string(), repository: v.optional(deployingRepository) },
  returns: publicConvexServer,
  handler: async (ctx, { sessionToken, name, ...asked }) => {
    const maybeRepository = Option.fromUndefinedOr(asked.repository);
    const reserved = await ctx.runMutation(internal.organizationCreations.reserve, {
      sessionToken,
      name,
      ...optionalField("repository", maybeRepository),
    });
    if (reserved.status === "ready") return reserved.server;
    const api = jiveTeamApi();
    const team = jiveTeam();
    if ((await teamOfToken(api)) !== team || name === JIVE_SERVER_PROJECT) throw new ConvexError("This is not an organization deployment target.");
    const creation = { sessionToken, name, team, reserved };
    const project = await projectFor(ctx, api, creation);
    const deployment = await deploymentFor(ctx, api, { ...creation, project });
    // Finalization authenticates again and uses the existing insert path, including its owner membership.
    const final = await ctx.runMutation(internal.organizationCreations.reserve, {
      sessionToken,
      name,
      ...optionalField("repository", maybeRepository),
    });
    if (final.status === "ready") return final.server;
    const server = { hosting: "managed" as const, url: deployment.deploymentUrl, team };
    const organizationId = await ctx.runMutation(internal.organizations.insert, {
      name,
      convexServer: server,
      createdByAccountId: reserved.accountId,
      sessionToken,
      bootstrapTemplate: Option.isNone(maybeRepository),
      ...optionalField("repository", maybeRepository),
    });
    await ctx.runAction(internal.billing.syncOrganizationLimits, { organizationId });
    return publicConvexServerOf(server);
  },
});
