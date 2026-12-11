import { v } from "convex/values";

export const signInCaller = v.object({ programs: v.array(v.string()), executableNames: v.optional(v.array(v.string())) });

/** Earlier daemons assembled programs from command lines. Only the dedicated executable-name field is displayable. */
export function executableCaller(caller: { readonly executableNames?: readonly string[] | undefined }) {
  const names = caller.executableNames?.slice(-8).map(name =>
    /^[\p{L}\p{N}_.+-]+$/u.test(name) && !name.startsWith("-") ? Array.from(name).slice(0, 80).join("") : "unknown",
  ) ?? [];
  return { programs: names };
}

export function storedCaller(caller: { readonly executableNames?: readonly string[] | undefined }) {
  return { programs: [], executableNames: executableCaller(caller).programs };
}
