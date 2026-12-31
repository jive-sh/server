import { ConvexError } from "convex/values";
import { Effect, Option, Result } from "effect";
import type { Doc } from "../_generated/dataModel";
import { allowedOrigins } from "./androidApps";
import { optionalField } from "./optionalField";
import { verifyAuthentication, verifyRegistration, type CeremonyFailed, type RelyingParty, type WebsiteDomainMissing } from "./webAuthn";
import { relyingPartyAnswering, websiteOf, type Website, type WebsiteDomainTooWide } from "./websiteDomain";

/** Runs a model effect, turning a failed ceremony into a ConvexError whose message the page shows. */
export async function run<A>(effect: Effect.Effect<A, CeremonyFailed | WebsiteDomainMissing | WebsiteDomainTooWide>): Promise<A> {
  const result = await Effect.runPromise(Effect.result(effect));
  if (Result.isSuccess(result)) return result.success;
  throw result.failure._tag === "CeremonyFailed" ? new ConvexError(result.failure.message) : new Error(result.failure.message);
}

export const currentWebsite = (): Promise<Website> => run(websiteOf(Option.fromUndefinedOr(process.env["WEBSITE_DOMAIN"])));

/**
 * Whether the passkey was made for the page that asks for it. A preview keeps each passkey's hostname, and one without it is
 * refused there. The one address keeps none, since every passkey it has was made for it.
 */
const isMadeFor = (input: { readonly website: Website; readonly relyingParty: RelyingParty; readonly passkey: Pick<Doc<"passkeys">, "relyingPartyId"> }) =>
  Option.match(Option.fromUndefinedOr(input.passkey.relyingPartyId), {
    onNone: () => input.website._tag === "OneAddress",
    onSome: (relyingPartyId) => relyingPartyId === input.relyingParty.id,
  });

/** Checks the response of a passkey just made. Answers what to store of it: on a preview, also the hostname it is for. */
export async function verifiedNewPasskey(input: { readonly website: Website; readonly challenge: string; readonly response: unknown }) {
  const { website, challenge, response } = input;
  const relyingParty = await run(relyingPartyAnswering({ website, response }));
  const expectedOrigins = await run(allowedOrigins({ relyingParty, response }));
  const passkey = await run(verifyRegistration({ relyingParty, expectedOrigins, challenge, response }));
  const maybeHostname = website._tag === "EachPreview" ? Option.some(relyingParty.id) : Option.none();
  return { ...passkey, ...optionalField("relyingPartyId", maybeHostname) };
}

/** Checks a stored passkey's answer to a challenge, and refuses one made for another preview. */
export async function verifyPasskeyAnswer(input: {
  readonly website: Website;
  readonly challenge: string;
  readonly response: unknown;
  readonly passkey: Pick<Doc<"passkeys">, "credentialId" | "publicKey" | "relyingPartyId">;
}): Promise<void> {
  const { website, challenge, response, passkey } = input;
  const relyingParty = await run(relyingPartyAnswering({ website, response }));
  const expectedOrigins = await run(allowedOrigins({ relyingParty, response }));
  await run(verifyAuthentication({ relyingParty, expectedOrigins, challenge, response, passkey }));
  if (!isMadeFor({ website, relyingParty, passkey })) {
    throw new ConvexError("This passkey was made on another preview, and each preview has passkeys of its own. Create an account on this one.");
  }
}
