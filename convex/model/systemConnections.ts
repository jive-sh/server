import type { Doc, Id } from "../_generated/dataModel";
import type { DatabaseReader } from "../_generated/server";
import { organizationsForMember } from "./organizationMembership";

/** What a person's sign-in to a system serves: their organizations there, and how far each reaches. */

/** What one organization may do with the sign-in, and no further, whatever a grant of it names. */
export interface ConnectionUse {
  readonly organization: Doc<"organizations">["_id"];
  readonly reach: ReadonlyArray<string>;
}

/** A GitHub account's login, as it can be an organization's reach: never "*", which would reach every account. */
const GITHUB_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;

/** The GitHub accounts each owned organization reaches, from its owner binding or recorded repositories. */
export function githubUses(
  owned: ReadonlyArray<Pick<Doc<"organizations">, "_id" | "githubOwner">>,
  repositoryOwners: ReadonlyMap<Id<"organizations">, ReadonlyArray<string>> = new Map(),
): ReadonlyArray<ConnectionUse> {
  return owned.flatMap(({ _id, githubOwner }) => {
    const names = githubOwner === undefined ? repositoryOwners.get(_id) ?? [] : [githubOwner.login];
    const reach = [...new Set(names.filter((name) => GITHUB_LOGIN.test(name)).map((name) => name.toLowerCase()))];
    return reach.length === 0 ? [] : [{ organization: _id, reach }];
  });
}

export async function githubUsesOfAccount(db: DatabaseReader, accountId: Id<"accounts">) {
  const owned = await organizationsForMember(db, accountId, true);
  const byRepository = await Promise.all(owned.filter(({ githubOwner }) => githubOwner === undefined).map(async ({ _id }) => {
    const repositories = await db.query("codeRepositories").withIndex("by_organization", (q) => q.eq("organizationId", _id)).collect();
    return [_id, repositories.map(({ owner }) => owner)] as const;
  }));
  return { owned, uses: githubUses(owned, new Map(byRepository)) };
}

const ONE_TIME_CODE_KEYS = ["code", "codeVerifier", "redirectUri"];
const LONGEST_BLOB = 1024;

/** Whether what connect code brought is a one-time code with its verifier and nothing more: never a token. */
export function isOneTimeCode(blob: string): boolean {
  if (blob.length > LONGEST_BLOB) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(blob);
  } catch {
    return false;
  }
  if (typeof parsed !== "object" || parsed === null) return false;
  const entries = Object.entries(parsed);
  return entries.length === ONE_TIME_CODE_KEYS.length
    && entries.every(([key, value]) => ONE_TIME_CODE_KEYS.includes(key) && typeof value === "string" && value !== "");
}

/** Jira's extension sends an authorization code and PKCE verifier, never a token. */
export function isJiraAuthorization(blob: string): boolean {
  if (blob.length > 4096) return false;
  let parsed: unknown;
  try { parsed = JSON.parse(blob); } catch { return false; }
  if (typeof parsed !== "object" || parsed === null || Object.keys(parsed).length !== 2) return false;
  return "code" in parsed && typeof parsed.code === "string" && parsed.code.trim() !== ""
    && "codeVerifier" in parsed && typeof parsed.codeVerifier === "string" && /^[A-Za-z0-9._~-]{43,128}$/.test(parsed.codeVerifier);
}
