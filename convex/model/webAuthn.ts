import { generateAuthenticationOptions, generateRegistrationOptions, verifyAuthenticationResponse, verifyRegistrationResponse } from "@simplewebauthn/server";
import { Data, Effect, Option, Schema, SchemaIssue, Struct, pipe } from "effect";
import { optionalField } from "./optionalField";
import { fromBase64Url, toBase64Url } from "./tokens";

/**
 * Passkey ceremonies through `@simplewebauthn/server` (Web Crypto only), run in actions. The relying party is
 * the website's registrable domain, `jive.sh` in production, so the passkeys skill-sync registered on
 * `*.jive.sh` pages work here too. The accepted origins are the website's own and the Android apps its asset links
 * grant its passkeys to (`androidApps.ts`). A pull request's server has a website for each preview (`websiteDomain.ts`).
 *
 * Every passkey is discoverable (`residentKey: "required"`), so signing in needs no username, and user
 * verification is required, so a sign-in proves a person, not only a device.
 */

/** `WEBSITE_DOMAIN` is unset, so no ceremony can say which relying party it is for. */
export class WebsiteDomainMissing extends Data.TaggedError("WebsiteDomainMissing") {
  override get message(): string {
    return "WEBSITE_DOMAIN is not set on this deployment";
  }
}

/** The browser's response did not verify. `message` is safe to show the person. */
export class CeremonyFailed extends Data.TaggedError("CeremonyFailed")<{ readonly message: string }> {}

export interface RelyingParty {
  readonly id: string;
  readonly origin: string;
}

/** The relying party for `WEBSITE_DOMAIN`: its host without a port, and its origin (http only on localhost). */
export const relyingPartyOf = (maybeWebsiteDomain: Option.Option<string>): Effect.Effect<RelyingParty, WebsiteDomainMissing> =>
  pipe(
    maybeWebsiteDomain,
    Option.filter((domain) => domain !== ""),
    Option.match({
      onNone: () => Effect.fail(new WebsiteDomainMissing()),
      onSome: (domain) => {
        const local = domain === "localhost" || domain.startsWith("localhost:") || domain.startsWith("127.0.0.1");
        return Effect.succeed({ id: domain.replace(/:.*$/s, ""), origin: `${local ? "http" : "https"}://${domain}` });
      },
    }),
  );

const failed = (ceremony: string, reason: string) => new CeremonyFailed({ message: `The passkey ${ceremony} could not be verified: ${reason}` });
const reasonOf = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause));

/** What the library reads of a new passkey's response. The page or app sends it, so nothing of its shape is certain. */
const RegistrationResponse = Schema.Struct({
  id: Schema.String,
  rawId: Schema.String,
  type: Schema.Literal("public-key"),
  response: Schema.Struct({ clientDataJSON: Schema.String, attestationObject: Schema.String }),
});

/** What the library reads of an assertion. */
const AuthenticationResponse = Schema.Struct({
  id: Schema.String,
  rawId: Schema.String,
  type: Schema.Literal("public-key"),
  response: Schema.Struct({
    clientDataJSON: Schema.String,
    authenticatorData: Schema.String,
    signature: Schema.String,
    userHandle: Schema.OptionFromOptionalNullOr(Schema.String),
  }),
});

const formatIssue = SchemaIssue.makeFormatterDefault();
const decodeResponse = <A>(
  schema: Schema.Codec<A, unknown>,
  input: { readonly response: unknown; readonly ceremony: string },
): Effect.Effect<A, CeremonyFailed> =>
  Effect.mapError(Schema.decodeUnknownEffect(schema)(input.response), ({ issue }) => failed(input.ceremony, formatIssue(issue)));

const WithClientData = Schema.Struct({ response: Schema.Struct({ clientDataJSON: Schema.String }) });
const ClientData = Schema.fromJsonString(Schema.Struct({ origin: Schema.String }));

/** The origin the authenticator signed over, in the response's `clientDataJSON`, before anything is verified; none when it can't be read. */
export const signedOriginOf = (response: unknown): Option.Option<string> =>
  pipe(
    Schema.decodeUnknownOption(WithClientData)(response),
    Option.flatMap(({ response: { clientDataJSON } }) => Option.liftThrowable(atob)(clientDataJSON.replaceAll("-", "+").replaceAll("_", "/"))),
    Option.flatMap(Schema.decodeUnknownOption(ClientData)),
    Option.map(({ origin }) => origin),
  );

/** What the library is told where a prompt names no relying party, since it takes a name; the prompt then leaves it out. */
const UNNAMED = "unnamed.invalid";

/** Options as JSON: the library sets fields it leaves empty (`extensions`), which Convex's return validation refuses. */
const asJson = (options: object): unknown => Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown))(JSON.stringify(options));

/**
 * Options for creating a passkey. The challenge is passed as bytes: given a string, the library would
 * base64url-encode its UTF-8, and the browser would sign a challenge other than the one stored.
 */
export function registrationOptions(input: {
  /** None leaves it out, and the browser takes the hostname of the page it is on. */
  readonly maybeRelyingPartyId: Option.Option<string>;
  readonly challenge: string;
  readonly webAuthnUserId: string;
  readonly username: string;
  /** Passkeys the account already has, so an authenticator holding one of them does not make a second. */
  readonly excludeCredentialIds: ReadonlyArray<string>;
}): Effect.Effect<unknown> {
  return Effect.map(
    Effect.promise(() =>
      generateRegistrationOptions({
        rpID: Option.getOrElse(input.maybeRelyingPartyId, () => UNNAMED),
        rpName: "Jive",
        userName: input.username,
        userID: new TextEncoder().encode(input.webAuthnUserId),
        challenge: fromBase64Url(input.challenge),
        attestationType: "none",
        authenticatorSelection: { residentKey: "required", userVerification: "required" },
        excludeCredentials: input.excludeCredentialIds.map((id) => ({ id })),
      }),
    ),
    (options) => asJson(Option.isSome(input.maybeRelyingPartyId) ? options : { ...options, rp: Struct.omit(options.rp, ["id"]) }),
  );
}

export function verifyRegistration(input: {
  readonly relyingParty: RelyingParty;
  /** The website's origin, plus any app origins `allowedOrigins` (androidApps.ts) admits for this response. */
  readonly expectedOrigins: ReadonlyArray<string>;
  readonly challenge: string;
  readonly response: unknown;
}): Effect.Effect<{ readonly credentialId: string; readonly publicKey: string }, CeremonyFailed> {
  return Effect.gen(function* () {
    const response = yield* decodeResponse(RegistrationResponse, { response: input.response, ceremony: "registration" });
    const verification = yield* Effect.tryPromise({
      try: () =>
        verifyRegistrationResponse({
          response: { ...response, clientExtensionResults: {} },
          expectedChallenge: input.challenge,
          expectedOrigin: [...input.expectedOrigins],
          expectedRPID: input.relyingParty.id,
          requireUserVerification: true,
        }),
      catch: (cause) => failed("registration", reasonOf(cause)),
    });
    if (!verification.verified) return yield* new CeremonyFailed({ message: "The passkey could not be verified" });
    const { credential } = verification.registrationInfo;
    return { credentialId: credential.id, publicKey: toBase64Url(credential.publicKey) };
  });
}

/**
 * Options for an assertion. Signing in lists no credentials, so the authenticator offers whatever passkeys it holds for
 * `jive.sh`; authorizing a change to an account lists that account's.
 */
export function authenticationOptions(input: {
  /** None leaves it out, and the browser takes the hostname of the page it is on. */
  readonly maybeRelyingPartyId: Option.Option<string>;
  readonly challenge: string;
  readonly allowCredentialIds: ReadonlyArray<string>;
}): Effect.Effect<unknown> {
  return Effect.map(
    Effect.promise(() =>
      generateAuthenticationOptions({
        rpID: Option.getOrElse(input.maybeRelyingPartyId, () => UNNAMED),
        challenge: fromBase64Url(input.challenge),
        allowCredentials: input.allowCredentialIds.map((id) => ({ id })),
        userVerification: "required",
      }),
    ),
    (options) => asJson(Option.isSome(input.maybeRelyingPartyId) ? options : Struct.omit(options, ["rpId"])),
  );
}

/** The passkey a response says answered, by its credential id; none for a response that names none. */
export const claimedCredentialId = (response: unknown): Option.Option<string> =>
  Option.map(Schema.decodeUnknownOption(Schema.Struct({ id: Schema.String }))(response), ({ id }) => id);

export function verifyAuthentication(input: {
  readonly relyingParty: RelyingParty;
  readonly expectedOrigins: ReadonlyArray<string>;
  readonly challenge: string;
  readonly response: unknown;
  readonly passkey: { readonly credentialId: string; readonly publicKey: string };
}): Effect.Effect<void, CeremonyFailed> {
  return Effect.gen(function* () {
    const {
      response: { userHandle, ...answer },
      ...named
    } = yield* decodeResponse(AuthenticationResponse, { response: input.response, ceremony: "sign-in" });
    const verification = yield* Effect.tryPromise({
      try: () =>
        verifyAuthenticationResponse({
          response: { ...named, response: { ...answer, ...optionalField("userHandle", userHandle) }, clientExtensionResults: {} },
          expectedChallenge: input.challenge,
          expectedOrigin: [...input.expectedOrigins],
          expectedRPID: input.relyingParty.id,
          requireUserVerification: true,
          // Always zero: no counter is kept (see `passkeys` in the schema).
          credential: { id: input.passkey.credentialId, publicKey: fromBase64Url(input.passkey.publicKey), counter: 0 },
        }),
      catch: (cause) => failed("sign-in", reasonOf(cause)),
    });
    if (!verification.verified) return yield* new CeremonyFailed({ message: "The passkey could not be verified" });
  });
}
