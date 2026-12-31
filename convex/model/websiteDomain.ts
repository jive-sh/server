import { Data, Effect, Option, pipe } from "effect";
import { CeremonyFailed, relyingPartyOf, signedOriginOf, type RelyingParty, type WebsiteDomainMissing } from "./webAuthn";

/**
 * Which pages are this server's website, from `WEBSITE_DOMAIN`.
 *
 * Production names one address (`jive.sh`). A pull request's server names every preview of the app
 * (`jive-sh--*.expo.app`), since each has a hostname of its own that isn't known when the server is deployed. `expo.app`
 * is on the Public Suffix List, so a passkey can't be shared between those hostnames
 * (https://www.w3.org/TR/webauthn-3/#rp-id): each is a relying party of its own, with its own passkeys.
 */
export type Website = Data.TaggedEnum<{
  OneAddress: { readonly relyingParty: RelyingParty };
  /** Each `https://<before><run><after>`, where the run is letters, digits and hyphens. */
  EachPreview: { readonly before: string; readonly after: string };
}>;
export const Website = Data.taggedEnum<Website>();

/** `WEBSITE_DOMAIN` has a `*` that could take in somebody else's website. */
export class WebsiteDomainTooWide extends Data.TaggedError("WebsiteDomainTooWide") {
  override get message(): string {
    return 'WEBSITE_DOMAIN may have one *, as the end of its first label after "--", such as my-app--*.expo.app';
  }
}

/**
 * The one form a `*` is taken in: `<project>--*.<domain>`. Expo gives a project the hostnames `<project>--<deployment>`,
 * and no project may have two hyphens in a row in its own name, so everything after the first `--` is that project's.
 * Without the `--`, `jive-sh*.expo.app` would take in the project `jive-shop`.
 */
const EACH_PREVIEW = /^([a-z0-9]+(?:-[a-z0-9]+)*--)\*((?:\.[a-z0-9]+(?:-+[a-z0-9]+)*){2,})$/;

/** What the `*` stands for: never empty, and no dot, port or capital, which a browser never writes in an origin. */
const RUN = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
/** The longest label a hostname can have (https://www.rfc-editor.org/rfc/rfc1035#section-2.3.4). */
const LONGEST_LABEL = 63;

const SCHEME = "https://";

export function websiteOf(maybeWebsiteDomain: Option.Option<string>): Effect.Effect<Website, WebsiteDomainMissing | WebsiteDomainTooWide> {
  const maybePattern = Option.filter(maybeWebsiteDomain, (domain) => domain.includes("*"));
  if (Option.isNone(maybePattern)) return Effect.map(relyingPartyOf(maybeWebsiteDomain), (relyingParty) => Website.OneAddress({ relyingParty }));
  const maybeParts = Option.map(Option.fromNullOr(EACH_PREVIEW.exec(maybePattern.value)), (match) =>
    Option.all({ before: Option.fromUndefinedOr(match[1]), after: Option.fromUndefinedOr(match[2]) }),
  );
  return Option.match(Option.flatten(maybeParts), {
    onNone: () => Effect.fail(new WebsiteDomainTooWide()),
    onSome: (parts) => Effect.succeed(Website.EachPreview(parts)),
  });
}

/** The website's relying party at `origin`, exactly as a browser writes one; none when the page isn't the website's. */
export const relyingPartyAt = (website: Website, origin: string): Option.Option<RelyingParty> =>
  Website.$match(website, {
    OneAddress: ({ relyingParty }) => (origin === relyingParty.origin ? Option.some(relyingParty) : Option.none()),
    EachPreview: ({ before, after }) => {
      if (!origin.startsWith(`${SCHEME}${before}`) || !origin.endsWith(after)) return Option.none();
      const run = origin.slice(SCHEME.length + before.length, origin.length - after.length);
      if (!RUN.test(run) || before.length + run.length > LONGEST_LABEL) return Option.none();
      return Option.some({ id: `${before}${run}${after}`, origin });
    },
  });

/** The id a passkey prompt names. A preview's names none, and the browser takes the hostname of the page it is on. */
export const promptedRelyingPartyId = (website: Website): Option.Option<string> =>
  Website.$match(website, { OneAddress: ({ relyingParty }) => Option.some(relyingParty.id), EachPreview: () => Option.none() });

/**
 * The relying party a passkey's response must be checked against. One address is that whatever the response says, so the
 * checks refuse another origin. For previews it is the page the passkey signed for, once that page is one of them.
 */
export const relyingPartyAnswering = (input: { readonly website: Website; readonly response: unknown }): Effect.Effect<RelyingParty, CeremonyFailed> =>
  Website.$match(input.website, {
    OneAddress: ({ relyingParty }) => Effect.succeed(relyingParty),
    EachPreview: () =>
      pipe(
        signedOriginOf(input.response),
        Option.flatMap((origin) => relyingPartyAt(input.website, origin)),
        Option.match({
          onNone: () => Effect.fail(new CeremonyFailed({ message: "The passkey could not be verified: its page is not a preview of this app" })),
          onSome: Effect.succeed,
        }),
      ),
  });

/** The page a program sends a person to for signing in; none when the website has no one address. */
export const loginOriginOf = (website: Website): Option.Option<string> =>
  Website.$match(website, { OneAddress: ({ relyingParty }) => Option.some(relyingParty.origin), EachPreview: () => Option.none() });

/** The origin whose pages may read an answer: the one address whoever asks, or the asking page when it is a preview. */
export const readableFrom = (website: Website, maybeAsking: Option.Option<string>): Option.Option<string> =>
  Website.$match(website, {
    OneAddress: ({ relyingParty }) => Option.some(relyingParty.origin),
    EachPreview: () =>
      Option.map(
        Option.flatMap(maybeAsking, (origin) => relyingPartyAt(website, origin)),
        ({ origin }) => origin,
      ),
  });
