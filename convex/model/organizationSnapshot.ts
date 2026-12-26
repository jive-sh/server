import { v } from "convex/values";
import { Option } from "effect";
import { managedServerOf, type ConvexServer } from "./convexServers";
import { measuredBilling } from "./organizationBilling";
import { organizationWorkflows } from "./organizationWorkflows";

export const snapshotTarget = v.object({ url: v.string(), team: v.number() });
export const snapshotBilling = v.union(measuredBilling, v.object({ status: v.literal("unavailable") }));

export const organizationSnapshot = {
  organizationId: v.id("organizations"),
  workflows: v.optional(v.object({ target: snapshotTarget, sampledAt: v.number(), value: organizationWorkflows })),
  billing: v.optional(v.object({ target: snapshotTarget, sampledAt: v.number(), month: v.number(), value: snapshotBilling })),
};

/** Whether what was read from `target` was read from the organization's managed server. */
export const isTargetOf = (maybeServer: Option.Option<ConvexServer>, target: { readonly url: string; readonly team: number }): boolean =>
  Option.exists(managedServerOf(maybeServer), ({ url, team }) => url === target.url && team === target.team);

export function utcMonth(at: number) {
  const date = new Date(at);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1);
}
