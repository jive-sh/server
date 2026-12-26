import { v } from "convex/values";
import { Option } from "effect";
import { query } from "./_generated/server";
import { readPackageNames } from "./packageIndex";

/** Compatibility for installed app versions. Community Workflows now uses packageIndex:list. */
export const list = query({
  args: { sessionToken: v.optional(v.string()) },
  returns: v.array(v.object({ name: v.string(), npmUrl: v.string() })),
  handler: async ({ db }) => (await readPackageNames({ db, maybeKind: Option.some("workflow") })).map(({ name, npmUrl }) => ({ name, npmUrl })),
});
