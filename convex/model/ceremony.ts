import { ConvexError } from "convex/values";
import { Effect, Option, Result } from "effect";
import { relyingPartyOf, type CeremonyFailed, type RelyingParty, type WebsiteDomainMissing } from "./webAuthn";

/** Runs a model effect, turning a failed ceremony into a ConvexError whose message the page shows. */
export async function run<A>(effect: Effect.Effect<A, CeremonyFailed | WebsiteDomainMissing>): Promise<A> {
  const result = await Effect.runPromise(Effect.result(effect));
  if (Result.isSuccess(result)) return result.success;
  throw result.failure._tag === "CeremonyFailed" ? new ConvexError(result.failure.message) : new Error(result.failure.message);
}

export const relyingParty = (): Promise<RelyingParty> => run(relyingPartyOf(Option.fromUndefinedOr(process.env["WEBSITE_DOMAIN"])));
