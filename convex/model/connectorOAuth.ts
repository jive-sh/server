import { defineTable } from "convex/server";
import { v } from "convex/values";
import { connectorInputs, signInRefusal } from "./connectorSignInContract";
import type { OAuthDriver } from "./connectorSignInDrivers";
import { toBase64Url } from "./tokens";

export const CALLBACK_PATH = "/connectors/oauth/callback";
export const OAUTH_REQUEST_MS = 10 * 60 * 1000;
export const oauthState = v.union(
  v.object({ status: v.literal("waiting"), verifier: v.object({ sealed: v.string(), keyVersion: v.number() }) }),
  v.object({ status: v.literal("exchanging") }),
  v.object({ status: v.literal("completed"), connectionId: v.string() }),
  signInRefusal,
);
export const managedOAuthTarget = v.object({ name: v.string(), url: v.string() });
export const connectorOAuthRequests = defineTable({
  requestId: v.string(), stateHash: v.string(), owner: v.id("accounts"), session: v.id("sessions"),
  organization: v.id("organizations"), system: v.string(), expiresAt: v.number(), authorization: v.object({ sealed: v.string(), keyVersion: v.number() }), redirectUri: v.string(),
  inputs: connectorInputs, managedTarget: v.optional(managedOAuthTarget), state: oauthState,
}).index("by_request", ["requestId"]).index("by_state", ["stateHash"]).index("by_intent", ["owner", "organization", "system"]);

export async function oauthAuthorization(input: {
  driver: Pick<OAuthDriver, "authorizationEndpoint" | "clientId" | "scopes" | "parameters">; siteUrl: string; state: string; verifier: string;
}): Promise<{ authorizationUrl: string; redirectUri: string }> {
  const authorization = new URL(input.driver.authorizationEndpoint);
  const callback = new URL(CALLBACK_PATH, input.siteUrl);
  if ([authorization, callback].some((url) => url.protocol !== "https:" || url.username !== "" || url.password !== "")) {
    throw new Error("Connector authorization requires HTTPS endpoints.");
  }
  for (const [key, value] of Object.entries(input.driver.parameters ?? {})) authorization.searchParams.set(key, value);
  const challenge = toBase64Url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input.verifier))));
  for (const [key, value] of Object.entries({
    client_id: input.driver.clientId, redirect_uri: callback.href, response_type: "code",
    ...(input.driver.scopes.length === 0 ? {} : { scope: input.driver.scopes.join(" ") }),
    state: input.state, code_challenge: challenge, code_challenge_method: "S256",
  })) authorization.searchParams.set(key, value);
  return { authorizationUrl: authorization.href, redirectUri: callback.href };
}

export function callbackParameters(url: URL): { state: string; code?: string } | null {
  const states = url.searchParams.getAll("state");
  const codes = url.searchParams.getAll("code");
  const errors = url.searchParams.getAll("error");
  const state = states[0];
  if (states.length !== 1 || state === undefined || !/^[A-Za-z0-9_-]{43}$/.test(state)) return null;
  if (codes.length === 0 && errors.length === 1 && errors[0] !== "") return { state };
  const code = codes[0];
  if (errors.length !== 0 || codes.length !== 1 || code === undefined || code.length === 0 || code.length > 2048) return null;
  return { state, code };
}
