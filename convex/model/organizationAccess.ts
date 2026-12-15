import type { FunctionReturnType } from "convex/server";
import { v, type Infer } from "convex/values";
import { components } from "../_generated/api";
import type { MutationCtx } from "../_generated/server";
import { JIVE_SERVER_PROJECT, type ConvexServer } from "./convexServers";
import { memberOf } from "./memberOrganization";
import { ORGANIZATION_ACCESS_TOKEN_SECONDS } from "./organizationAccessToken";
import { liveSession } from "./sessions";
import { sha256Hex } from "./tokens";

export const accessBinding = v.object({
  sessionId: v.id("sessions"), membershipId: v.id("organizationMemberships"),
  deployment: v.string(), team: v.number(),
});

const person = {
  organization: v.string(), role: v.union(v.literal("owner"), v.literal("member")), expiresAt: v.number(),
};
export const issuedAccess = v.object({
  ...accessBinding.fields, ...person, account: v.id("accounts"), organizationId: v.id("organizations"),
  checkHash: v.string(), credentialHash: v.string(),
});
export const confirmedMember = v.object({
  ...person, account: v.string(), organizationId: v.string(), deployment: v.string(), nonce: v.string(),
});

export function managedForMembership(name: string, server: ConvexServer | undefined): server is Extract<ConvexServer, { hosting: "managed" }> {
  return name !== JIVE_SERVER_PROJECT && server?.hosting === "managed" && server.url !== process.env.CONVEX_CLOUD_URL &&
    Number.isSafeInteger(server.team) && server.team > 0 &&
    server.team === Number(process.env.CONVEX_TEAM_ID) &&
    /^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.convex\.cloud$/.test(server.url);
}

/** Bind rotation of either credential without copying the session hash or the sealed key into another table. */
export function accessCredentialHash(input: {
  readonly tokenHash: string;
  readonly key: NonNullable<FunctionReturnType<typeof components.accountKeys.accessTokenSigningKey.active>>;
}) {
  const { tokenHash, key: { keyId, keyVersion, sealed, publicKey: { kid, x, y } } } = input;
  return sha256Hex(JSON.stringify({ tokenHash, keyId, keyVersion, sealed, kid, x, y }));
}

/** Both registration after signing and every nonce consumption run this check in their write transaction. */
export async function stillCurrent(input: { ctx: MutationCtx; issued: Infer<typeof issuedAccess> }) {
  const { ctx, issued } = input;
  const now = Date.now();
  if (!Number.isSafeInteger(issued.expiresAt) || issued.expiresAt <= now ||
      issued.expiresAt > now + ORGANIZATION_ACCESS_TOKEN_SECONDS * 1000) return false;
  const session = liveSession(await ctx.db.get(issued.sessionId));
  if (!session || session.accountId !== issued.account ||
      !Number.isSafeInteger(session.expiresAt) || session.expiresAt < issued.expiresAt) return false;
  const member = await memberOf(ctx.db, { session, name: issued.organization }).catch(() => null);
  if (!member || member.membershipId !== issued.membershipId || member.role !== issued.role ||
      member.organization._id !== issued.organizationId) return false;
  const server = member.organization.convexServer;
  if (!managedForMembership(issued.organization, server) || server.url !== issued.deployment || server.team !== issued.team) return false;
  const key = await ctx.runQuery(components.accountKeys.accessTokenSigningKey.active, {});
  return key !== null && issued.credentialHash === await accessCredentialHash({ tokenHash: session.tokenHash, key });
}
