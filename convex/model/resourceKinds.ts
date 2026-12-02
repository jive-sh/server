import type { ActionCtx } from "../_generated/server";
import { convexDeploymentOrganization } from "./convexDeploymentOrganization";
import { packageRegistryNpm } from "./packageRegistryNpm";
import type { ProvisionCaller } from "./provisionCaller";

/**
 * The resource kinds this server provisions, and the implementations of each it has installed (design page:
 * "each resource kind is a connector abstract with a standard 'make sure this exists' call; an implementation is a
 * library shipping the component"). A caller names the kind; the organization configured one implementation of it
 * (`resourceImplementations`), and `provision` calls that one.
 */

/** What `provision` answers, whatever the kind: jive-abstract-resource's `EnsureInstanceResult`. */
export type ProvisionResult =
  /**
   * `outputs` holds what the deploy job needs to use the instance, when the kind has any (a `convex-deployment`'s URL
   * and deploy key); `jive provision` prints them on stdout. They may be secret: never logged.
   */
  | { readonly status: "ready"; readonly instanceId: string; readonly instance: unknown; readonly outputs?: Readonly<Record<string, string>> }| { readonly status: "ready"; readonly instanceId: string; readonly instance: unknown }
  | { readonly status: "inProgress"; readonly retryAfterSeconds: number }
  | { readonly status: "personNeeded"; readonly reason: string; readonly url: string }
  | { readonly status: "refused"; readonly reason: string };

/** A provisioning `provision` hands an implementation once the session, organization and kind are resolved. */
export interface ProvisionRequest {
  /** The instance as the caller declared it, unchecked: the implementation validates it against its kind. */
  readonly instance: unknown;
  /** Who asks, and the pipeline that will use the instance. */
  readonly caller: ProvisionCaller;
  readonly organizationName: string;
}

/** One installed implementation of a resource kind: its package, and how to call its component's standard call. */
export interface ResourceImplementation {
  /** The resource package, as an organization configures it, e.g. "jive-connector-package-registry-npm". */
  readonly packageName: string;
  ensureInstance(ctx: ActionCtx, request: ProvisionRequest): Promise<ProvisionResult>;
}

export interface ResourceKind {
  /** The resource kind accepted by provisioning and stored in organization settings. */
  readonly kind: string;
  readonly implementations: ReadonlyArray<ResourceImplementation>;
  /**
   * Whether a deploy job must run on a branch or tag GitHub protects. Where it is false, the kind's implementation
   * decides which job may ask (`convexDeploymentOrganization.ts`: the shared pipeline's deploy job, on main, after a
   * push or a manual run), since GitHub protects no branch of a private repository on a free plan (decided with Alex,
   * 2026-11-30).
   */
  readonly requiresProtectedRef: boolean;
}

export const RESOURCE_KINDS: ReadonlyArray<ResourceKind> = [
  { kind: "connector-package-registry", implementations: [packageRegistryNpm], requiresProtectedRef: true },
  { kind: "convex-deployment", implementations: [convexDeploymentOrganization], requiresProtectedRef: false },
];

export function resourceKindNamed(kind: string): ResourceKind | undefined {
  return RESOURCE_KINDS.find((candidate) => candidate.kind === kind);
}

const previousResourceImplementations = [
  {
    kind: "connector-package-registry",
    previousName: "jive-resource-connector-package-registry-npm",
    canonicalName: packageRegistryNpm.packageName,
  },
  {
    kind: "convex-deployment",
    previousName: "jive-resource-convex-deployment-organization",
    canonicalName: convexDeploymentOrganization.packageName,
  },
];

export function canonicalResourceImplementation({ kind, implementation }: {
  kind: string;
  implementation: string;
}): string {
  const previous = previousResourceImplementations.find((entry) => entry.kind === kind && entry.previousName === implementation);
  return previous === undefined ? implementation : previous.canonicalName;
}
