import { httpRouter } from "convex/server";
import { Array as Arr, Option, Schema, String as Str, Struct, pipe } from "effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { api, components, internal } from "./_generated/api";
import { httpAction } from "./_generated/server";
import { CALLBACK_PATH, oauthCallbackOf } from "./model/connectorOAuth";
import { currentWebsite } from "./model/ceremony";
import { edgeInternalToken } from "./model/deploymentVariables";
import { optionalField } from "./model/optionalField";
import { parseOrganizationUuid } from "./model/organizationDomain";
import { readableFrom } from "./model/websiteDomain";
import { packageKindNamed, packageKinds } from "./packageIndex";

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
const decodeBody = Schema.decodeUnknownOption(Schema.fromJsonString(OpenForMachineBody));

/** What a header names, trimmed and cut to 64 characters; none when it is absent or blank. */
const addressIn = (maybeText: Option.Option<string>): Option.Option<string> =>
  pipe(maybeText, Option.map(Str.trim), Option.filter(Str.isNonEmpty), Option.map(Str.slice(0, 64)));

/** The client's address: the first `x-forwarded-for` entry Convex's edge adds, or none. */
export const addressOfClient = (headers: Headers): Option.Option<string> => {
  const maybeForwarded = Option.map(Option.fromNullOr(headers.get("x-forwarded-for")), (forwarded) => Arr.headNonEmpty(Str.split(forwarded, ",")));
  return Option.orElse(addressIn(maybeForwarded), () => addressIn(Option.fromNullOr(headers.get("x-real-ip"))));
};

const CheckInBody = Schema.Struct({
  sessionToken: Schema.String,
  deviceSecret: Schema.String,
  kind: Schema.Literals(["phone", "browser"]),
  osName: Schema.String,
  expoPushToken: Schema.optionalKey(Schema.String),
  running: Schema.optionalKey(
    Schema.Struct({
      release: Schema.String,
      app: Schema.optionalKey(
        Schema.Struct({
          runtime: Schema.String,
          channel: Schema.optionalKey(Schema.String),
          update: Schema.optionalKey(Schema.Struct({ id: Schema.String, publishedAt: Schema.Number })),
          updateCheck: Schema.optionalKey(Schema.String),
        }),
      ),
    }),
  ),
});
const decodeCheckIn = Schema.decodeUnknownOption(Schema.fromJsonString(CheckInBody));

const ComputerCheckInBody = Schema.Struct({
  sessionToken: Schema.String,
  machine: Schema.Struct({ publicKey: Schema.String, osName: Schema.String, keyStorage: Schema.String }),
  signedAt: Schema.Number,
  signature: Schema.String,
});
const decodeComputerCheckIn = Schema.decodeUnknownOption(Schema.fromJsonString(ComputerCheckInBody));

/**
 * Only the website's pages call `/device-check-in` from a browser; the app and `jive-daemon` are not browsers. A page that
 * asks a pull request's server and isn't one of its previews is named nowhere, so its browser lets it read nothing.
 */
const websiteHeaders = async (request: Request): Promise<Record<string, string>> => ({
  ...optionalField("access-control-allow-origin", readableFrom(await currentWebsite(), Option.fromNullOr(request.headers.get("origin")))),
  "access-control-allow-methods": "POST",
  "access-control-allow-headers": "content-type",
  vary: "origin",
});

/** A status alone, with no body: a 204 may not carry one, not even an empty text. */
const emptyResponse = (status: number, headers: Record<string, string> = {}): Response =>
  HttpServerResponse.toWeb(HttpServerResponse.empty({ status, headers }));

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
const decodeWorkerReport = Schema.decodeUnknownOption(Schema.fromJsonString(WorkerReportBody));
/** The component's answer, whose type its generated API leaves out. */
const decodeReportAnswer = Schema.decodeUnknownSync(Schema.Struct({ status: Schema.String }));

const http = httpRouter();

http.route({
  path: WORKER_REPORT_PATH,
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const text = await request.text();
    if (new TextEncoder().encode(text).length > WORKER_REPORT_MAX_BYTES) return emptyResponse(413);
    const maybeReport = decodeWorkerReport(text);
    if (Option.isNone(maybeReport)) return emptyResponse(400);
    const taken = decodeReportAnswer(await ctx.runAction(components.computeDigitalOcean.reports.report, { ...maybeReport.value }));
    return emptyResponse(taken.status === "accepted" ? 204 : 403);
  }),
});

/**
 * `POST /billing-status`: Jive's billing organization's server reports that an account's billing status changed, as
 * `{"token": "<billing status token>"}` (`model/billingStatusToken.ts`). 204 when recorded or older than the recorded
 * one, 403 when the token doesn't check.
 */
const BillingStatusBody = Schema.Struct({ token: Schema.String.check(Schema.isMaxLength(4096)) });
const decodeBillingStatus = Schema.decodeUnknownOption(Schema.fromJsonString(BillingStatusBody));
http.route({
  path: "/billing-status",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const maybeReport = decodeBillingStatus(await request.text());
    if (Option.isNone(maybeReport)) return emptyResponse(400);
    const outcome = await ctx.runAction(internal.billing.receiveStatus, maybeReport.value);
    return emptyResponse(outcome === "refused" ? 403 : 204);
  }),
});

http.route({
  path: CALLBACK_PATH,
  method: "GET",
  handler: httpAction(async (ctx, request) => {
    const maybeCallback = oauthCallbackOf(new URL(request.url));
    const connected =
      Option.isSome(maybeCallback) &&
      (await ctx.runAction(internal.connectorSignIns.receiveOAuth, {
        state: maybeCallback.value.state,
        ...optionalField("code", maybeCallback.value.maybeCode),
      }));
    const message = connected ? "Connection complete. Return to Jive." : "Connection could not be completed. Return to Jive.";
    return new Response(message, {
      status: connected ? 200 : 400,
      headers: { "cache-control": "no-store", "referrer-policy": "no-referrer", "content-type": "text/plain; charset=utf-8" },
    });
  }),
});

http.route({
  path: "/completion-index",
  method: "GET",
  handler: httpAction(async (ctx) => {
    const body = await ctx.runQuery(internal.workflowCatalogIndex.completionIndex, {});
    return new Response(body, {
      headers: { "content-type": "application/json", "access-control-allow-origin": "*", "cache-control": "public, max-age=60" },
    });
  }),
});

http.route({
  path: "/package-index",
  method: "GET",
  handler: httpAction(async (ctx, request) => {
    const values = new URL(request.url).searchParams.getAll("kind");
    const maybeKind = Option.flatMap(Arr.head(values), packageKindNamed);
    const headers = { "access-control-allow-origin": "*" };
    if (values.length > 1 || (values.length === 1 && Option.isNone(maybeKind))) {
      const allowed = packageKinds.map((kind, index) => (index === packageKinds.length - 1 ? "or " + kind : kind)).join(", ");
      return Response.json({ error: "kind must be " + allowed + "." }, { status: 400, headers });
    }
    return Response.json(await ctx.runQuery(api.packageIndex.list, optionalField("kind", maybeKind)), { headers });
  }),
});

/** Constant-time string comparison via SHA-256 digests so auth checks never leak token length or prefix timing. */
async function tokensEqual(presented: string, expected: string): Promise<boolean> {
  const encoder = new TextEncoder();
  const [presentedHash, expectedHash] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(presented)),
    crypto.subtle.digest("SHA-256", encoder.encode(expected)),
  ]);
  const a = new Uint8Array(presentedHash);
  const b = new Uint8Array(expectedHash);
  let diff = a.length ^ b.length;
  for (let i = 0; i < a.length; i += 1) {
    const byteA = Option.getOrElse(Option.fromUndefinedOr(a.at(i)), () => 0);
    const byteB = Option.getOrElse(Option.fromUndefinedOr(b.at(i)), () => 0);
    diff |= byteA ^ byteB;
  }
  return diff === 0;
}

/** Extracts a bearer secret from `Authorization: Bearer <token>`. */
const bearerTokenOf = (headers: Headers): Option.Option<string> =>
  pipe(
    Option.fromNullOr(headers.get("authorization")),
    Option.map(Str.trim),
    Option.filter((header) => header.toLowerCase().startsWith("bearer ")),
    Option.map((header) => header.slice("bearer ".length).trim()),
    Option.filter(Str.isNonEmpty),
  );

/**
 * `GET /internal/org-origin?uuid=<org-uuid>`: authenticated internal lookup for `@jive-sh/edge`'s `*.org.jive.sh`
 * proxy, resolving an organization's immutable UUID to its current Convex HTTP site URL (`{ uuid, name, convexSiteUrl }`).
 */
export const INTERNAL_ORG_ORIGIN_PATH = "/internal/org-origin";
http.route({
  path: INTERNAL_ORG_ORIGIN_PATH,
  method: "GET",
  handler: httpAction(async (ctx, request) => {
    const headers = { "cache-control": "no-store" };
    const maybeExpected = edgeInternalToken();
    const maybePresented = bearerTokenOf(request.headers);
    if (Option.isNone(maybeExpected) || Option.isNone(maybePresented) || !(await tokensEqual(maybePresented.value, maybeExpected.value))) {
      return Response.json({ error: "Unauthorized." }, { status: 401, headers });
    }
    const maybeUuid = Option.flatMap(Option.fromNullOr(new URL(request.url).searchParams.get("uuid")), parseOrganizationUuid);
    if (Option.isNone(maybeUuid)) {
      return Response.json({ error: "A valid organization uuid is required." }, { status: 400, headers });
    }
    const maybeOrigin = Option.fromNullOr(await ctx.runQuery(internal.organizations.originByUuid, { uuid: maybeUuid.value }));
    if (Option.isNone(maybeOrigin)) {
      return Response.json({ error: "Organization origin not found." }, { status: 404, headers });
    }
    return Response.json(maybeOrigin.value, { status: 200, headers });
  }),
});

/** The public key for verifying billing access tokens, once the first token has been issued. */
http.route({
  path: "/.well-known/jwks.json",
  method: "GET",
  handler: httpAction(async (ctx) => {
    const maybeAccessTokenKey = Option.fromNullOr(await ctx.runQuery(components.accountKeys.accessTokenSigningKey.active, {}));
    const keys = Option.toArray(Option.map(maybeAccessTokenKey, ({ publicKey }) => publicKey));
    return Response.json({ keys }, { headers: { "cache-control": "no-store" } });
  }),
});

/** `POST /device-check-in`: a phone's app or a browser says which device its session is on (`linkedDevices.ts`). */
http.route({
  path: "/device-check-in",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const headers = await websiteHeaders(request);
    const maybeBody = decodeCheckIn(await request.text());
    if (Option.isNone(maybeBody))
      return Response.json({ status: "refused", reason: "that is not a check-in of this server's shape" }, { status: 400, headers });
    const outcome = await ctx.runAction(internal.linkedDevices.checkInWithSecret, {
      ...maybeBody.value,
      ...optionalField("ipAddress", addressOfClient(request.headers)),
    });
    return Response.json(outcome, { status: outcome.status === "recorded" ? 200 : 403, headers });
  }),
});

http.route({
  path: "/device-check-in",
  method: "OPTIONS",
  handler: httpAction(async (_ctx, request) => emptyResponse(204, await websiteHeaders(request))),
});

/** `POST /computer-check-in`: `jive-daemon` says which computer its session is on, signed with the machine's key. */
http.route({
  path: "/computer-check-in",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const maybeBody = decodeComputerCheckIn(await request.text());
    if (Option.isNone(maybeBody))
      return Response.json({ status: "refused", reason: "that is not a check-in of this server's shape; upgrade jive" }, { status: 400 });
    const outcome = await ctx.runAction(internal.linkedDevices.checkInWithKey, {
      ...maybeBody.value,
      ...optionalField("ipAddress", addressOfClient(request.headers)),
    });
    return Response.json(outcome, { status: outcome.status === "recorded" ? 200 : 403 });
  }),
});

http.route({
  path: "/sign-in-requests",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const maybeBody = decodeBody(await request.text());
    if (Option.isNone(maybeBody))
      return Response.json({ status: "refused", reason: "that is not a sign-in request of this server's shape; upgrade jive" }, { status: 400 });
    const body = maybeBody.value;
    const outcome = await ctx.runAction(internal.signInRequests.openForMachine, {
      ...Struct.omit(body, ["callers"]),
      callers: body.callers.map((caller) => ({
        programs: [],
        executableNames: Option.match(Option.fromUndefinedOr(caller.executableNames), { onNone: () => [], onSome: (names) => [...names] }),
      })),
      ...optionalField("ipAddress", addressOfClient(request.headers)),
    });
    return Response.json(outcome, { status: outcome.status === "opened" ? 200 : 403 });
  }),
});

export default http;
