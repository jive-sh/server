import { httpRouter, makeFunctionReference } from "convex/server";
import { Schema } from "effect";
import { api, components, internal } from "./_generated/api";
import { httpAction } from "./_generated/server";
import { CALLBACK_PATH, callbackParameters } from "./model/connectorOAuth";
import { relyingParty } from "./model/ceremony";
import { ORG_PASSKEY_NPM_PATH, readOrgPasskeyNpmRequest } from "./model/orgPasskeyNpm";
import { toBase64Url } from "./model/tokens";
import { packageKindNamed } from "./packageIndex";

/**
 * `POST /sign-in-requests` on the deployment's site URL: how `jive-daemon` opens a sign-in request for its machine
 * (`signInRequests:openForMachine`). It is an HTTP route rather than an action only so the server learns the address
 * the request came from, which Convex gives an HTTP action in its forwarding headers and gives an action not at all.
 */

const OpenForMachineBody = Schema.Struct({
  previousSessionToken: Schema.optionalKey(Schema.String),
  machine: Schema.Struct({ publicKey: Schema.String, osName: Schema.String, keyStorage: Schema.String }),
  signedAt: Schema.Number,
  signature: Schema.String,
  jiveVersion: Schema.optionalKey(Schema.String),
  callers: Schema.Array(Schema.Struct({ programs: Schema.Array(Schema.String), executableNames: Schema.optionalKey(Schema.Array(Schema.String)) })),
});
const decodeBody = Schema.decodeUnknownOption(OpenForMachineBody);

/** The client's address: the first `x-forwarded-for` entry Convex's edge adds, or none. */
export function clientAddressOf(headers: Headers): string | undefined {
  const forwarded = headers.get("x-forwarded-for");
  const first = forwarded === null ? "" : forwarded.split(",")[0]!.trim();
  if (first !== "") return first.slice(0, 64);
  const real = headers.get("x-real-ip");
  return real === null || real.trim() === "" ? undefined : real.trim().slice(0, 64);
}

const CheckInBody = Schema.Struct({
  sessionToken: Schema.String,
  deviceSecret: Schema.String,
  kind: Schema.Literals(["phone", "browser"]),
  osName: Schema.String,
  expoPushToken: Schema.optionalKey(Schema.String),
  running: Schema.optionalKey(Schema.Struct({
    release: Schema.String,
    app: Schema.optionalKey(Schema.Struct({
      runtime: Schema.String,
      channel: Schema.optionalKey(Schema.String),
      update: Schema.optionalKey(Schema.Struct({ id: Schema.String, publishedAt: Schema.Number })),
      updateCheck: Schema.optionalKey(Schema.String),
    })),
  })),
});
const decodeCheckIn = Schema.decodeUnknownOption(CheckInBody);

const ComputerCheckInBody = Schema.Struct({
  sessionToken: Schema.String,
  machine: Schema.Struct({ publicKey: Schema.String, osName: Schema.String, keyStorage: Schema.String }),
  signedAt: Schema.Number,
  signature: Schema.String,
});
const decodeComputerCheckIn = Schema.decodeUnknownOption(ComputerCheckInBody);

/** Only the website's pages call `/device-check-in` from a browser; the app and `jive-daemon` are not browsers. */
const websiteHeaders = async (): Promise<Record<string, string>> => ({
  "access-control-allow-origin": (await relyingParty()).origin,
  "access-control-allow-methods": "POST",
  "access-control-allow-headers": "content-type",
  vary: "origin",
});

/**
 * `POST /connectors/compute/digitalocean/worker-report`: where each DigitalOcean worker's droplet posts its result
 * once, with the one-time secret made for that worker (the compute connector's `WORKER_REPORT_URL`). The component
 * takes it or not, and the droplet learns only which. It needs no session: the secret, single-use and good only for its
 * own worker until its deadline, is the proof.
 */
export const WORKER_REPORT_PATH = "/connectors/compute/digitalocean/worker-report";
/** The 64 KiB of output a droplet sends, base64, and the rest of its JSON, with room to spare. */
const WORKER_REPORT_MAX_BYTES = 128 * 1024;
const WorkerReportBody = Schema.Struct({
  worker: Schema.String,
  secret: Schema.String,
  exitCode: Schema.NullOr(Schema.Number),
  timedOut: Schema.Boolean,
  outputBase64: Schema.String,
});
const decodeWorkerReport = Schema.decodeUnknownOption(WorkerReportBody);

const http = httpRouter();

http.route({
  path: WORKER_REPORT_PATH,
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const text = await request.text();
    if (new TextEncoder().encode(text).length > WORKER_REPORT_MAX_BYTES) return new Response(null, { status: 413 });
    const json: unknown = (() => { try { return JSON.parse(text); } catch { return null; } })();
    const body = decodeWorkerReport(json);
    if (body._tag === "None") return new Response(null, { status: 400 });
    const taken = await ctx.runAction(components.computeDigitalOcean.reports.report, { ...body.value });
    return new Response(null, { status: taken.status === "accepted" ? 204 : 403 });
  }),
});

/**
 * `POST /billing-status`: Jive's billing organization's server reports that an account's billing status changed, as
 * `{"token": "<billing status token>"}` (`model/billingStatusToken.ts`). 204 when recorded or older than the recorded
 * one, 403 when the token doesn't check.
 */
const BillingStatusBody = Schema.Struct({ token: Schema.String.check(Schema.isMaxLength(4096)) });
const decodeBillingStatus = Schema.decodeUnknownOption(BillingStatusBody);
http.route({
  path: "/billing-status",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const body = decodeBillingStatus(await request.json().catch(() => null));
    if (body._tag === "None") return new Response(null, { status: 400 });
    const outcome = await ctx.runAction(internal.billing.receiveStatus, body.value);
    return new Response(null, { status: outcome === "refused" ? 403 : 204 });
  }),
});

http.route({
  path: CALLBACK_PATH,
  method: "GET",
  handler: httpAction(async (ctx, request) => {
    const parameters = callbackParameters(new URL(request.url));
    const connected = parameters !== null && await ctx.runAction(internal.connectorSignIns.receiveOAuth, parameters);
    const message = connected ? "Connection complete. Return to Jive." : "Connection could not be completed. Return to Jive.";
    return new Response(message, {
      status: connected ? 200 : 400,
      headers: { "cache-control": "no-store", "referrer-policy": "no-referrer", "content-type": "text/plain; charset=utf-8" },
    });
  }),
});

http.route({
  path: "/package-index",
  method: "GET",
  handler: httpAction(async (ctx, request) => {
    const values = new URL(request.url).searchParams.getAll("kind");
    const kind = values[0] === undefined ? undefined : packageKindNamed(values[0]);
    const headers = { "access-control-allow-origin": "*" };
    if (values.length > 1 || (values.length === 1 && kind === undefined)) {
      return Response.json({ error: "kind must be abstraction, connector, or workflow." }, { status: 400, headers });
    }
    const packages = await ctx.runQuery(api.packageIndex.list, kind === undefined ? {} : { kind });
    return Response.json(packages, { headers });
  }),
});

/**
 * `GET /.well-known/jwks.json`: jive-sh's worker key, as before, and Jive's access token key, which an organization's own
 * server trusts for the tokens `organizations:accessToken` signs. Each appears once it exists.
 */
http.route({
  path: "/.well-known/jwks.json",
  method: "GET",
  handler: httpAction(async (ctx) => {
    const workerKeys = await ctx.runQuery(makeFunctionReference<"query">("organizations:workerPublicKeys"), {});
    const accessTokenKey = await ctx.runQuery(components.accountKeys.accessTokenSigningKey.active, {});
    const keys = accessTokenKey === null ? workerKeys : [...workerKeys, accessTokenKey.publicKey];
    return Response.json({ keys }, { headers: { "cache-control": "no-store" } });
  }),
});

/** `POST /device-check-in`: a phone's app or a browser says which device its session is on (`linkedDevices.ts`). */
http.route({
  path: "/device-check-in",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const headers = await websiteHeaders();
    const maybeBody = decodeCheckIn(await request.json().catch(() => null));
    if (maybeBody._tag === "None") return Response.json({ status: "refused", reason: "that is not a check-in of this server's shape" }, { status: 400, headers });
    const ipAddress = clientAddressOf(request.headers);
    const outcome = await ctx.runAction(internal.linkedDevices.checkInWithSecret, { ...maybeBody.value, ...(ipAddress === undefined ? {} : { ipAddress }) });
    return Response.json(outcome, { status: outcome.status === "recorded" ? 200 : 403, headers });
  }),
});

http.route({
  path: "/device-check-in",
  method: "OPTIONS",
  handler: httpAction(async () => new Response(null, { status: 204, headers: await websiteHeaders() })),
});

/** `POST /computer-check-in`: `jive-daemon` says which computer its session is on, signed with the machine's key. */
http.route({
  path: "/computer-check-in",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const maybeBody = decodeComputerCheckIn(await request.json().catch(() => null));
    if (maybeBody._tag === "None") return Response.json({ status: "refused", reason: "that is not a check-in of this server's shape; upgrade jive" }, { status: 400 });
    const ipAddress = clientAddressOf(request.headers);
    const outcome = await ctx.runAction(internal.linkedDevices.checkInWithKey, { ...maybeBody.value, ...(ipAddress === undefined ? {} : { ipAddress }) });
    return Response.json(outcome, { status: outcome.status === "recorded" ? 200 : 403 });
  }),
});

/**
 * `POST /org-passkey/npm`: the npm connector asks this deployment to sign a WebAuthn ceremony with the organization's
 * passkey. The body is sealed under `CONNECTION_KEY`. The response is the credential id and the raw ECDSA signature.
 * A challenge page is not handled here; the connector posts npm's form itself.
 */
http.route({
  path: ORG_PASSKEY_NPM_PATH,
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const text = await request.text();
    if (new TextEncoder().encode(text).length > 16_000) return new Response(null, { status: 413 });
    const json: unknown = (() => { try { return JSON.parse(text); } catch { return null; } })();
    const parsed = await readOrgPasskeyNpmRequest(json, process.env.CONNECTION_KEY, Date.now());
    if (parsed === null) return new Response(null, { status: 403 });
    const key = await ctx.runQuery(components.accountKeys.orgKeychain.lookup, {
      organizationId: parsed.organizationId, rpId: "www.npmjs.com",
    });
    if (key === null) return new Response(null, { status: 404 });
    const signed = await ctx.runAction(components.accountKeys.orgKeychain.sign, {
      organizationId: parsed.organizationId,
      passkeyId: key.passkeyId,
      challenge: parsed.challenge.buffer,
    });
    return Response.json({ credentialId: key.credentialId, signature: toBase64Url(new Uint8Array(signed.signature)) });
  }),
});

http.route({
  path: "/sign-in-requests",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const maybeBody = decodeBody(await request.json().catch(() => null));
    if (maybeBody._tag === "None") return Response.json({ status: "refused", reason: "that is not a sign-in request of this server's shape; upgrade jive" }, { status: 400 });
    const body = maybeBody.value;
    const ipAddress = clientAddressOf(request.headers);
    const outcome = await ctx.runAction(internal.signInRequests.openForMachine, {
      ...(body.previousSessionToken === undefined ? {} : { previousSessionToken: body.previousSessionToken }),
      machine: body.machine,
      signedAt: body.signedAt,
      signature: body.signature,
      ...(body.jiveVersion === undefined ? {} : { jiveVersion: body.jiveVersion }),
      callers: body.callers.map(({ executableNames }) => ({ programs: [], executableNames: [...executableNames ?? []] })),
      ...(ipAddress === undefined ? {} : { ipAddress }),
    });
    return Response.json(outcome, { status: outcome.status === "opened" ? 200 : 403 });
  }),
});

export default http;
