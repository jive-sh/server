import { Effect, Schema, pipe } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

/**
 * Where a sign-in request came from, roughly, for the approval page and the phone (Alex, 2026-11-28: "api for now. but
 * yeah protect privacy"). The server alone asks ipinfo.is (https://ipinfo.is/, whose policy says "Lookup queries are
 * not stored or logged"), sends only the address, and keeps only the city, region, country and coordinates rounded to
 * a tenth of a degree (about 11 km). A private or reserved address, a slow answer or a failure leaves the location out;
 * opening the request never waits more than `LOOKUP_TIMEOUT`.
 */

export interface CoarseLocation {
  readonly city?: string;
  readonly region?: string;
  /** Two letters (`CA`). */
  readonly countryCode?: string;
  readonly latitude: number;
  readonly longitude: number;
}

const LOOKUP_TIMEOUT = "2 seconds";
// Tests point it at a fake.
const lookupOrigin = () => process.env.IP_LOCATION_URL ?? "https://ipinfo.is";

const Answer = Schema.Struct({
  city: Schema.optionalKey(Schema.String),
  region: Schema.optionalKey(Schema.String),
  country: Schema.optionalKey(Schema.Struct({ short_name: Schema.optionalKey(Schema.String) })),
  latitude: Schema.Number,
  longitude: Schema.Number,
});

/** Addresses no lookup can place: private, loopback, link-local, carrier-grade NAT and unique-local ranges. */
const NOT_PUBLIC = /^(10\.|127\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|::1$|f[cd]|fe80:)/i;
const LOOKS_LIKE_IP = /^[0-9a-f:.]+$/i;

const round = (degrees: number) => Math.round(degrees * 10) / 10;
const named = (value: string | undefined) => value === undefined || value.trim() === "" ? undefined : value.trim().slice(0, 80);

export async function coarseLocationOf(ipAddress: string): Promise<CoarseLocation | undefined> {
  if (!LOOKS_LIKE_IP.test(ipAddress) || NOT_PUBLIC.test(ipAddress)) return undefined;
  return await Effect.runPromise(pipe(
    Effect.gen(function* () {
      const client = HttpClient.filterStatusOk(yield* HttpClient.HttpClient);
      const response = yield* client.execute(HttpClientRequest.get(`${lookupOrigin()}/${encodeURIComponent(ipAddress)}`));
      return yield* HttpClientResponse.schemaBodyJson(Answer)(response);
    }),
    Effect.map((answer): CoarseLocation => {
      const city = named(answer.city);
      const region = named(answer.region);
      const countryCode = named(answer.country?.short_name);
      return {
        ...(city === undefined ? {} : { city }),
        ...(region === undefined ? {} : { region }),
        ...(countryCode === undefined ? {} : { countryCode }),
        latitude: round(answer.latitude),
        longitude: round(answer.longitude),
      };
    }),
    Effect.timeout(LOOKUP_TIMEOUT),
    Effect.provide(FetchHttpClient.layer),
    Effect.orElseSucceed(() => undefined),
  ));
}

/** `Toronto, Ontario, CA`: what a person reads for a location. */
export const placeNameOf = (location: CoarseLocation): string | undefined => {
  const parts = [location.city, location.region, location.countryCode].filter((part): part is string => part !== undefined);
  return parts.length === 0 ? undefined : parts.join(", ");
};
