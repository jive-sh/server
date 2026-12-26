import { v, type Infer } from "convex/values";
import { Option } from "effect";

export const signInCaller = v.object({ programs: v.array(v.string()), executableNames: v.optional(v.array(v.string())) });

type SignInCaller = Pick<Infer<typeof signInCaller>, "executableNames">;

/** Earlier daemons assembled programs from command lines. Only the dedicated executable-name field is displayable. */
export function executableCaller(caller: SignInCaller) {
  const names = Option.getOrElse(Option.fromUndefinedOr(caller.executableNames), () => []);
  return {
    programs: names.slice(-8).map((name) =>
      /^[\p{L}\p{N}_.+-]+$/u.test(name) && !name.startsWith("-") ? Array.from(name).slice(0, 80).join("") : "unknown"),
  };
}

export function storedCaller(caller: SignInCaller) {
  return { programs: [], executableNames: executableCaller(caller).programs };
}
