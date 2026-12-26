import { expect, mock, setSystemTime, test } from "bun:test";
import { convexTest } from "convex-test";
import { api, internal } from "../convex/_generated/api";
import schema from "../convex/schema";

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
    entries: () => t.run(({ db }) => db.query("publicPackageNames").withIndex("by_name").collect()),
    workflows: () => t.query(api.workflows.list, { sessionToken: token }),
    list: (kind: "abstraction" | "connector" | "resource-provider" | "workflow") => t.query(api.packageIndex.list, { kind }),
  };
}

function fakeNpm(names: string[], missingCursor?: string) {
  const starts: string[] = [];
  const get = mock(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(String(input));
    expect(url.origin + url.pathname).toBe("https://replicate.npmjs.com/registry/_all_docs");
    expect(new Headers(init?.headers).get("npm-replication-opt-in")).toBe("true");
    expect(url.searchParams.get("inclusive_end")).toBe("false");
    expect(url.searchParams.has("include_docs")).toBe(false);
    const start = JSON.parse(url.searchParams.get("startkey")!) as string;
    const end = JSON.parse(url.searchParams.get("endkey")!) as string;
    expect(start).not.toContain("@");
    expect(end).not.toContain("@");
    starts.push(start);
    // Return short pages and simulate one unpublished cursor to exercise inclusive paging.
    const ids = names.filter((name) => name >= start && name < end && !(name === start && start === missingCursor)).sort().slice(0, 2);
    return Response.json({ rows: ids.map((id) => ({ id })) });
  });
  const original = globalThis.fetch;
  globalThis.fetch = Object.assign(get, { preconnect: original.preconnect });
  return { starts, requests: get.mock.calls, restore: () => { globalThis.fetch = original; } };
}

test("each minute adds new names from every convention and preserves existing names and first-seen times", async () => {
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
    ...Object.keys(kinds), "@jive-team/agentic-workflow-hidden", "jive-agentic-workflow-", "jive-resource-provider-",
    "unrelated-package", "example-tool-x", "jive-chat-x", "jive-abstract", "jive-connector", "jive-resource-provider",
  ];
  const npm = fakeNpm(names, "jive-agentic-workflow-alpha");
  try {
    const { refresh, entries, list, workflows } = await fixture();
    expect(await workflows()).toEqual([]);
    expect(npm.requests).toHaveLength(0);
    expect(await refresh()).toBe(Object.keys(kinds).length);
    const first = await entries();
    expect(first.map(({ name, kind, firstSeenAt }) => ({ name, kind, firstSeenAt }))).toEqual(
      Object.entries(kinds).sort(([left], [right]) => left.localeCompare(right))
        .map(([name, kind]) => ({ name, kind, firstSeenAt: firstMinute })),
    );
    expect(npm.starts).toContain("jive-agentic-workflow-alpha");
    expect(new Set(npm.starts.filter((start) => start.endsWith("-")))).toEqual(new Set([
      "jive-abstract-", "jive-agentic-workflow-", "jive-connector-", "jive-resource-provider-",
    ]));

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
    expect(second.find(({ name }) => name === newName)).toMatchObject({ kind: "workflow", firstSeenAt: secondMinute });
    expect(second.filter(({ name }) => name !== newName)).toEqual(first);
  } finally {
    npm.restore();
    setSystemTime();
  }
});
