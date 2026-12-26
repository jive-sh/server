import { expect, test } from "bun:test";
import { githubUses, isJiraAuthorization, isOneTimeCode } from "../convex/model/systemConnections";
import { Option } from "effect";
import { idOf, type Row, withNulls } from "./support/calls";

/** Which organizations a sign-in serves and what each reaches, and what may be brought. */

const acme = { _id: idOf("organizations", "acme"), githubOwner: { id: "1", login: "Acme" } };
const labs = { _id: idOf("organizations", "labs"), githubOwner: { id: "2", login: "acme-labs" } };

test("serves every organization the account owns, each reaching its own GitHub account only", () => {
  expect(githubUses([acme, labs])).toEqual([
    { organization: acme._id, reach: ["acme"] },
    { organization: labs._id, reach: ["acme-labs"] },
  ]);
});

test("a repository-registered organization uses its recorded GitHub owner", () => {
  const empires = { _id: idOf("organizations", "empires") };
  const repositories = new Map([[empires._id, ["Open-Empires", "open-empires", "*"]]]);
  expect(githubUses([acme, empires], repositories)).toEqual([
    { organization: acme._id, reach: ["acme"] },
    { organization: empires._id, reach: ["open-empires"] },
  ]);
});

test("serves nothing for an account that owns none", () => {
  expect(githubUses([])).toEqual([]);
});

test.each([
  { name: "no GitHub account", bound: {} },
  { name: "every account", bound: { githubOwner: { id: "1", login: "*" } } },
  { name: "an empty login", bound: { githubOwner: { id: "1", login: "" } } },
  { name: "a login with a path", bound: { githubOwner: { id: "1", login: "acme/site" } } },
] satisfies ReadonlyArray<{ readonly name: string; readonly bound: Pick<Row<"organizations">, "githubOwner"> }>)(
  "leaves out an organization bound to $name, and keeps the others",
  ({ bound }) => {
    expect(githubUses([{ _id: idOf("organizations", "other"), ...bound }, labs])).toEqual([{ organization: labs._id, reach: ["acme-labs"] }]);
  },
);

const code = { code: "c", codeVerifier: "v", redirectUri: "http://127.0.0.1:51739/callback" };

test("a one-time code with its verifier is taken", () => {
  expect(isOneTimeCode(JSON.stringify(code))).toBe(true);
});

test.each([
  { name: "a token", blob: "gho_token" },
  { name: "a stored credential", blob: JSON.stringify(withNulls({ accessToken: Option.some("gho_token"), refreshToken: Option.none() })) },
  { name: "a code with a token beside it", blob: JSON.stringify({ ...code, accessToken: "gho_token" }) },
  { name: "three other values", blob: JSON.stringify({ accessToken: "gho_token", refreshToken: "r", scope: "repo" }) },
  { name: "a code without its verifier", blob: JSON.stringify({ code: "c", redirectUri: "r" }) },
  { name: "an empty code", blob: JSON.stringify({ ...code, code: "" }) },
  { name: "a code that isn't text", blob: JSON.stringify({ ...code, code: 1 }) },
  { name: "a list", blob: JSON.stringify(["code", "codeVerifier", "redirectUri"]) },
  { name: "nothing", blob: "null" },
  { name: "more than a code is", blob: JSON.stringify({ ...code, code: "c".repeat(2000) }) },
])("$name is not", ({ blob }) => {
  expect(isOneTimeCode(blob)).toBe(false);
});

test("Jira accepts a code and PKCE verifier without a token or a caller-chosen redirect", () => {
  const jira = { code: "one-time-code", codeVerifier: "a".repeat(43) };
  expect(isJiraAuthorization(JSON.stringify(jira))).toBe(true);
  for (const blob of [
    JSON.stringify({ ...jira, accessToken: "fake-token" }),
    JSON.stringify({ ...jira, redirectUri: "https://example.com" }),
    JSON.stringify({ ...jira, codeVerifier: "short" }),
    JSON.stringify({ ...jira, codeVerifier: "a/".repeat(43) }),
    JSON.stringify({ ...jira, code: " " }),
    JSON.stringify({ ...jira, code: "c".repeat(4096) }),
    "not-json",
  ])
    expect(isJiraAuthorization(blob)).toBe(false);
});
