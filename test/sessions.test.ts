import { describe, expect, test } from "bun:test";
import { Glob } from "bun";
import { resolve } from "node:path";

/**
 * Only `insertAccountSession` in `model/sessions.ts` opens a session on `@jive-sh/server`, reached only after a
 * passkey ceremony. Pipeline sessions are permanently removed from the central server; CI jobs authenticate directly
 * with their organization server.
 */

const CONVEX_DIR = resolve(import.meta.dir, "../convex");

/** The one file allowed to write the sessions table. */
const WRITERS: Readonly<Record<string, string>> = {
  sessions: "model/sessions.ts",
};

/** The only write that creates a row, `db.insert`, names its table; `patch` and `replace` change existing rows. */
const SESSION_INSERT = /\.insert\(\s*["'`](sessions|pipelineSessions)["'`]/g;

describe("opening a session", () => {
  test("only model/sessions.ts inserts sessions and no file inserts pipelineSessions", async () => {
    const inserts: Array<string> = [];
    for await (const file of new Glob("**/*.ts").scan(CONVEX_DIR)) {
      if (file.startsWith("_generated/")) continue;
      const source = await Bun.file(resolve(CONVEX_DIR, file)).text();
      for (const match of source.matchAll(SESSION_INSERT)) inserts.push(`${match.slice(1).join("")} in ${file}`);
    }
    expect(inserts.sort()).toEqual(
      Object.entries(WRITERS)
        .map(([table, file]) => `${table} in ${file}`)
        .sort(),
    );
  });

  test("insertAccountSession is reached only after a passkey ceremony", async () => {
    const callers: Array<string> = [];
    for await (const file of new Glob("**/*.ts").scan(CONVEX_DIR)) {
      if (file.startsWith("_generated/")) continue;
      const source = await Bun.file(resolve(CONVEX_DIR, file)).text();
      for (const writer of ["insertAccountSession", "insertPipelineSession"]) {
        if (new RegExp(`\\b${writer}\\(`).test(source) && !Object.values(WRITERS).includes(file)) callers.push(`${writer} in ${file}`);
      }
    }
    expect(callers.sort()).toEqual(["insertAccountSession in auth.ts", "insertAccountSession in signInRequests.ts"]);
  });
});
