import { ConvexError, v } from "convex/values";
import { Array as Arr, Effect, Option, Schema, pipe } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { internal } from "./_generated/api";
import { internalAction, internalMutation, internalQuery, mutation, query } from "./_generated/server";
import { approvalRegistrations, registrationWithToken } from "./model/approvalDevices";
import { liveSession } from "./model/sessions";
import { UPDATE_FOR_SESSIONS } from "./model/sessionAdmins";
import { describeMachine, signInRequestNotification } from "./model/signInRequests";

/**
 * Phone approval (Alex, 2026-11-01: "once an account is registered someone can enable phone approval such that
 * authn requests from cli will come to a signed in phone and if i approve on my phone then the session token will
 * be granted to the requestor"):
 *
 * 1. The Jive app on a phone, signed in with the account's passkey, calls `enable` with its Expo push token.
 * 2. A program opening a sign-in request names the account by its last session token (`signInRequests:open`), and
 *    the request is pushed to every approval device of that account (`pushSignInRequest`).
 * 3. Tapping the notification opens the request in the app, whose passkey ceremony approves it through
 *    `auth:signIn`, as the website's does; the program's `claim` then answers with its session.
 *
 * Pushes go through Expo's push service (https://docs.expo.dev/push-notifications/sending-notifications/), which
 * delivers to Android through the FCM key EAS holds for the app.
 */

/** The Android notification channel the app creates for sign-in requests, so they ring at high importance. */
export const SIGN_IN_REQUEST_CHANNEL = "sign-in-requests";

const device = v.object({ label: v.string(), createdAt: v.number() });

// Retired clients receive an explicit update message on their previous settings calls.
export const enable = mutation({
  args: { sessionToken: v.string(), expoPushToken: v.string(), label: v.string() },
  returns: v.null(),
  handler: () => {
    throw new ConvexError(UPDATE_FOR_SESSIONS);
  },
});

export const disable = mutation({
  args: { sessionToken: v.string(), expoPushToken: v.string() },
  returns: v.null(),
  handler: () => {
    throw new ConvexError(UPDATE_FOR_SESSIONS);
  },
});

export const list = query({
  args: { sessionToken: v.string() },
  returns: v.union(v.null(), v.array(device)),
  handler: async (ctx, { sessionToken }) => {
    const maybeSession = await liveSession(ctx.db, sessionToken);
    if (Option.isNone(maybeSession)) return;
    return (await approvalRegistrations(ctx.db, maybeSession.value.accountId)).map(({ label, createdAt }) => ({ label, createdAt }));
  },
});

export const pushTargets = internalQuery({
  args: { accountId: v.id("accounts"), requestId: v.id("signInRequests") },
  returns: v.object({ title: v.string(), body: v.string(), expoPushTokens: v.array(v.string()) }),
  handler: async (ctx, { accountId, requestId }) => {
    const maybeRequest = Option.fromNullOr(await ctx.db.get(requestId));
    const devices = await approvalRegistrations(ctx.db, accountId);
    const maybeOpener = Option.flatMapNullishOr(maybeRequest, (request) => request.machine);
    const maybeMachine = Option.isNone(maybeOpener)
      ? Option.none()
      : Option.some(await describeMachine(ctx.db, { maybeAccountId: Option.some(accountId), machine: maybeOpener.value }));
    return { ...signInRequestNotification({ maybeRequest, maybeMachine }), expoPushTokens: devices.map((row) => row.expoPushToken) };
  },
});

export const forgetUnregistered = internalMutation({
  args: { expoPushTokens: v.array(v.string()) },
  returns: v.null(),
  handler: async (ctx, { expoPushTokens }) => {
    for (const expoPushToken of expoPushTokens) {
      const maybeRegistration = await registrationWithToken(ctx.db, expoPushToken);
      if (Option.isSome(maybeRegistration)) await ctx.db.delete(maybeRegistration.value._id);
    }
  },
});

const Tickets = Schema.Struct({
  data: Schema.Array(
    Schema.Struct({
      status: Schema.String,
      details: Schema.OptionFromOptionalKey(Schema.Struct({ error: Schema.OptionFromOptionalKey(Schema.String) })),
    }),
  ),
});

/**
 * Pushes one sign-in request to the account's approval devices, at most 100 (Expo's per-request limit), and forgets
 * any token Expo answers `DeviceNotRegistered` for. A push that fails changes nothing else: the request can still be
 * approved on the website.
 */
export const pushSignInRequest = internalAction({
  args: { accountId: v.id("accounts"), requestId: v.id("signInRequests"), expiresAt: v.number() },
  returns: v.null(),
  handler: async (ctx, { accountId, requestId, expiresAt }) => {
    const { title, body, expoPushTokens } = await ctx.runQuery(internal.approvalDevices.pushTargets, { accountId, requestId });
    const targets = expoPushTokens.slice(0, 100);
    if (targets.length === 0) return;
    const ttl = Math.max(1, Math.floor((expiresAt - Date.now()) / 1000));
    const messages = targets.map((to) => ({
      to,
      title,
      body,
      data: { kind: "signInRequest", requestId },
      priority: "high",
      ttl,
      channelId: SIGN_IN_REQUEST_CHANNEL,
    }));
    // Tests point it at a fake push service.
    const url = Option.getOrElse(Option.fromUndefinedOr(process.env["EXPO_PUSH_URL"]), () => "https://exp.host/--/api/v2/push/send");
    const tickets = await Effect.runPromise(
      pipe(
        Effect.gen(function* () {
          const client = HttpClient.filterStatusOk(yield* HttpClient.HttpClient);
          const request = yield* HttpClientRequest.bodyJson(HttpClientRequest.post(url), messages);
          const response = yield* client.execute(HttpClientRequest.setHeader(request, "accept", "application/json"));
          return yield* HttpClientResponse.schemaBodyJson(Tickets)(response);
        }),
        Effect.provide(FetchHttpClient.layer),
      ),
    );
    // Expo answers one ticket for each message, in their order.
    const errorOf = (index: number) =>
      pipe(
        Arr.get(tickets.data, index),
        Option.flatMap(({ details }) => details),
        Option.flatMap(({ error }) => error),
      );
    const unregistered = targets.filter((_, index) => Option.contains(errorOf(index), "DeviceNotRegistered"));
    if (unregistered.length > 0) await ctx.runMutation(internal.approvalDevices.forgetUnregistered, { expoPushTokens: unregistered });
  },
});
