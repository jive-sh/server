import { httpRouter } from "convex/server";
import { Schema } from "effect";
import { internal } from "./_generated/api";
import { httpAction } from "./_generated/server";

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
  callers: Schema.Array(Schema.Struct({ programs: Schema.Array(Schema.String) })),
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

const http = httpRouter();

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
      callers: body.callers.map(({ programs }) => ({ programs: [...programs] })),
      ...(ipAddress === undefined ? {} : { ipAddress }),
    });
    return Response.json(outcome, { status: outcome.status === "opened" ? 200 : 403 });
  }),
});

export default http;
