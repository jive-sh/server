import { expect, mock, setSystemTime, test } from "bun:test";
import { convexTest } from "convex-test";
import { api, internal } from "../convex/_generated/api";
import schema from "../convex/schema";
import { Array as Arr, Option } from "effect";
import { answerRequests, printedText } from "./support/calls";

const modules = {
  "../convex/_generated/api.js": () => import("../convex/_generated/api.js"),
  "../convex/packageIndex.ts": () => import("../convex/packageIndex"),
  "../convex/workflows.ts": () => import("../convex/workflows"),
};
const token = "catalog-fixture";

async function fixture() {
  const t = convexTest(schema, modules);
  await t.run(({ db }) => db.insert("organizations", { name: "jive-team" }));
  return {
    t,
    refresh: () => t.action(internal.packageIndex.refresh, {}),
    entries: () => t.run(({ db }) => db.query("publicPackageNames").withIndex("by_name").take(256)),
    workflows: () => t.query(api.workflows.list, { sessionToken: token }),
    list: (kind: "abstraction" | "connector" | "resource-provider" | "workflow") => t.query(api.packageIndex.list, { kind }),
  };
}

/** npm's names, but for `unpublished`, which are cursors to pages that no longer start with themselves. */
function fakeNpm(names: string[], unpublished: ReadonlyArray<string> = []) {
  const starts: string[] = [];
  const get = mock(async (request: Request) => {
    const url = new URL(request.url);
    expect(url.origin + url.pathname).toBe("https://replicate.npmjs.com/registry/_all_docs");
    expect(Option.fromNullOr(request.headers.get("npm-replication-opt-in"))).toEqual(Option.some("true"));
    expect(Option.fromNullOr(url.searchParams.get("inclusive_end"))).toEqual(Option.some("false"));
    expect(url.searchParams.has("include_docs")).toBe(false);
    const bound = (name: string) => printedText(Option.getOrThrow(Option.fromNullOr(url.searchParams.get(name))));
    const start = bound("startkey");
    const end = bound("endkey");
    expect(start).not.toContain("@");
    expect(end).not.toContain("@");
    starts.push(start);
    // Return short pages and simulate one unpublished cursor to exercise inclusive paging.
    const ids = names
      .filter((name) => name >= start && name < end && !(name === start && unpublished.includes(name)))
      .sort()
      .slice(0, 2);
    return Response.json({ rows: ids.map((id) => ({ id })) });
  });
  return { starts, requests: get.mock.calls, restore: answerRequests(get) };
}

test("each minute adds new names from every convention, keeps the first-seen times of names npm still lists, and removes the rest", async () => {
  const firstMinute = Date.parse("2026-12-02T00:01:00Z");
  const secondMinute = firstMinute + 60_000;
  setSystemTime(firstMinute);
  const kinds = {
    "jive-abstract-library": "abstraction",
    "jive-abstract-connector-dns": "abstraction",
    "jive-connector-dns-x": "connector",
    "jive-resource-provider-observability": "resource-provider",
    "jive-agentic-workflow-alpha": "workflow",
    "jive-agentic-workflow-zeta": "workflow",
  } as const;
  const names = [
    ...Object.keys(kinds),
    "@jive-team/agentic-workflow-hidden",
    "jive-agentic-workflow-",
    "jive-resource-provider-",
    "unrelated-package",
    "example-tool-x",
    "jive-chat-x",
    "jive-abstract",
    "jive-connector",
    "jive-resource-provider",
  ];
  const npm = fakeNpm(names, ["jive-agentic-workflow-alpha"]);
  try {
    const { refresh, entries, list, workflows } = await fixture();
    expect(await workflows()).toEqual([]);
    expect(npm.requests).toHaveLength(0);
    expect(await refresh()).toBe(Object.keys(kinds).length);
    const first = await entries();
    expect(first.map(({ name, kind, firstSeenAt }) => ({ name, kind, firstSeenAt }))).toEqual(
      Object.entries(kinds)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([name, kind]) => ({ name, kind, firstSeenAt: firstMinute })),
    );
    expect(npm.starts).toContain("jive-agentic-workflow-alpha");
    expect(new Set(npm.starts.filter((start) => start.endsWith("-")))).toEqual(
      new Set(["jive-abstract-", "jive-agentic-workflow-", "jive-connector-", "jive-resource-provider-"]),
    );

    const requests = npm.requests.length;
    const result = (name: string) => ({ name, npmUrl: "https://www.npmjs.com/package/" + name });
    expect(await workflows()).toEqual(["alpha", "zeta"].map((suffix) => result("jive-agentic-workflow-" + suffix)));
    expect((await list("workflow")).map(({ name, npmUrl }) => ({ name, npmUrl }))).toEqual(await workflows());
    expect((await list("abstraction")).map(({ name }) => name)).toEqual(["jive-abstract-connector-dns", "jive-abstract-library"]);
    expect((await list("connector")).map(({ name }) => name)).toEqual(["jive-connector-dns-x"]);
    expect((await list("resource-provider")).map(({ name }) => name)).toEqual(["jive-resource-provider-observability"]);
    expect(npm.requests).toHaveLength(requests);

    const newName = "jive-agentic-workflow-next";
    names.splice(names.indexOf("jive-abstract-library"), 1, newName);
    setSystemTime(secondMinute);
    expect(await refresh()).toBe(1);
    expect(await refresh()).toBe(0);
    const second = await entries();
    expect(Option.getOrThrow(Arr.findFirst(second, ({ name }) => name === newName))).toMatchObject({ kind: "workflow", firstSeenAt: secondMinute });
    expect(second.filter(({ name }) => name !== newName)).toEqual(first.filter(({ name }) => name !== "jive-abstract-library"));
    expect((await list("abstraction")).map(({ name }) => name)).toEqual(["jive-abstract-connector-dns"]);
  } finally {
    npm.restore();
    setSystemTime();
  }
});

test("a minute in which npm lists the same names as the last complete walk leaves the stored names unread and unchanged", async () => {
  const names = ["jive-agentic-workflow-alpha", "jive-connector-dns-x"];
  const npm = fakeNpm(names);
  try {
    const { t, refresh, entries } = await fixture();
    expect(await refresh()).toBe(2);
    // A row only the indexer's reconciliation would remove: still there after a minute in which npm's names are unchanged,
    // which shows that minute neither reread nor rewrote the stored names.
    const stray = "jive-connector-never-listed";
    await t.run(({ db }) => db.insert("publicPackageNames", { name: stray, kind: "connector", firstSeenAt: 1 }));
    expect(await refresh()).toBe(0);
    expect((await entries()).map(({ name }) => name)).toEqual([...names, stray].sort());

    // A changed answer runs the whole reconciliation again: it adds the new name and removes what npm doesn't list.
    names.push("jive-abstract-next");
    expect(await refresh()).toBe(1);
    expect((await entries()).map(({ name }) => name)).toEqual(["jive-abstract-next", "jive-agentic-workflow-alpha", "jive-connector-dns-x"]);
  } finally {
    npm.restore();
  }
});
