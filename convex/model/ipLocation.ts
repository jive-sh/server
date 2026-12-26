import type { Infer } from "convex/values";
import { Effect, Option, Schema, String as Str, pipe } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import type { coarseLocation } from "../schema";
import { optionalField } from "./optionalField";

/**
 * Where a sign-in request came from, roughly, for the approval page and the phone (Alex, 2026-11-28: "api for now. but
 * yeah protect privacy"). The server alone asks ipinfo.is (https://ipinfo.is/, whose policy says "Lookup queries are
 * not stored or logged"), sends only the address, and keeps only the city, region, country and coordinates rounded to
 * a tenth of a degree (about 11 km). A private or reserved address, a slow answer or a failure leaves the location out;
 * opening the request never waits more than `LOOKUP_TIMEOUT`.
 */

export type CoarseLocation = Infer<typeof coarseLocation>;

const LOOKUP_TIMEOUT = "2 seconds";
// Tests point it at a fake.
const lookupOrigin = () => Option.getOrElse(Option.fromUndefinedOr(process.env["IP_LOCATION_URL"]), () => "https://ipinfo.is");

const OptionalString = Schema.OptionFromOptionalKey(Schema.String);
const Answer = Schema.Struct({
  city: OptionalString,
  region: OptionalString,
  country: Schema.OptionFromOptionalKey(Schema.Struct({ short_name: OptionalString })),
  latitude: Schema.Number,
  longitude: Schema.Number,
});

/** Addresses no lookup can place: private, loopback, link-local, carrier-grade NAT and unique-local ranges. */
const NOT_PUBLIC = /^(10\.|127\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|::1$|f[cd]|fe80:)/i;
const LOOKS_LIKE_IP = /^[0-9a-f:.]+$/i;

const round = (degrees: number) => Math.round(degrees * 10) / 10;
const named = (maybeText: Option.Option<string>) =>
  pipe(
    maybeText,
    Option.map(Str.trim),
    Option.filter(Str.isNonEmpty),
    Option.map((text) => text.slice(0, 80)),
  );

/** Where the address is; none for one no lookup can place, and when the lookup failed or was slow. */
export async function placeOfAddress(ipAddress: string): Promise<Option.Option<CoarseLocation>> {
  if (!LOOKS_LIKE_IP.test(ipAddress) || NOT_PUBLIC.test(ipAddress)) return Option.none();
  return await Effect.runPromise(
    pipe(
      Effect.gen(function* () {
        const client = HttpClient.filterStatusOk(yield* HttpClient.HttpClient);
        const response = yield* client.execute(HttpClientRequest.get(`${lookupOrigin()}/${encodeURIComponent(ipAddress)}`));
        return yield* HttpClientResponse.schemaBodyJson(Answer)(response);
      }),
      Effect.map((answer): CoarseLocation => ({
        ...optionalField("city", named(answer.city)),
        ...optionalField("region", named(answer.region)),
        // Two letters (`CA`).
        ...optionalField("countryCode", named(Option.flatMap(answer.country, ({ short_name }) => short_name))),
        latitude: round(answer.latitude),
        longitude: round(answer.longitude),
      })),
      Effect.timeout(LOOKUP_TIMEOUT),
      Effect.provide(FetchHttpClient.layer),
      // Opening a request never fails for its place: it is shown without one, as the comment above says.
      Effect.option,
    ),
  );
}
