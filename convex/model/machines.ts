import { Option } from "effect";

/** The longest nickname a machine keeps. */
const MAX_NICKNAME_LENGTH = 80;

/** A nickname as typed, trimmed and capped; none for a blank one. */
export function typedNickname(typed: string): Option.Option<string> {
  const nickname = typed.trim().slice(0, MAX_NICKNAME_LENGTH);
  return nickname === "" ? Option.none() : Option.some(nickname);
}

/**
 * The nickname a person typed for a machine, trimmed and capped; an empty one falls back to `fallback`, the name the
 * machine's operating system gives it, since trusting is naming and the nickname starts as that name (Alex,
 * 2026-11-28: "when trusting a machine you can decide the nickname for it which is preset to the machine's current
 * name via its OS").
 */
export const nicknameOf = (input: { readonly typed: string; readonly fallback: string }): string =>
  Option.getOrElse(typedNickname(input.typed), () => input.fallback);
