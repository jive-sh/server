import { v } from "convex/values";
import type { ConvexServer } from "./convexServers";
import { measuredBilling } from "./organizationBilling";
import { organizationWorkflows } from "./organizationWorkflows";

export const snapshotTarget = v.object({ url: v.string(), team: v.number() });
export const snapshotBilling = v.union(measuredBilling, v.object({ status: v.literal("unavailable") }));

export const organizationSnapshot = {
  organizationId: v.id("organizations"),
  workflows: v.optional(v.object({ target: snapshotTarget, sampledAt: v.number(), value: organizationWorkflows })),
  billing: v.optional(v.object({ target: snapshotTarget, sampledAt: v.number(), month: v.number(), value: snapshotBilling })),
};

export function sameSnapshotTarget(server: ConvexServer | undefined, target: { url: string; team: number }) {
  return server?.hosting === "managed" && server.url === target.url && server.team === target.team;
}

export function utcMonth(at: number) {
  const date = new Date(at);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1);
}
