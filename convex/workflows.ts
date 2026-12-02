import { v } from "convex/values";
import { query } from "./_generated/server";
import { publicPackageName, readPackageNames } from "./packageIndex";

export const list = query({
  args: { sessionToken: v.string() },
  returns: v.array(publicPackageName),
  handler: ({ db }, { sessionToken }) => readPackageNames({ db, sessionToken, kind: "workflow" }),
});
