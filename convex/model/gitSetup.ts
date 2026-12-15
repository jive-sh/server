import { Context, Effect, Equal, Option, Schema, pipe } from "effect";
import { gitHost } from "jive-abstract-resource-provider-git-host";
import type { Doc, Id } from "../_generated/dataModel";
import type { DatabaseReader } from "../_generated/server";
import { resolveSession } from "./sessions";

interface Member {
  readonly organizationId: Id<"organizations">;
  readonly organization: string;
  readonly membershipId: Id<"organizationMemberships">;
  readonly role: Doc<"organizationMemberships">["role"];
  readonly deployment: { readonly team: number; readonly url: string };
}

interface Directory {
  readonly accountId: Id<"accounts">;
  readonly sessionId: Id<"sessions">;
  readonly members: readonly Member[];
}

/** Read in a fresh core transaction each time. A missing tenant cannot establish a negative answer. */
export async function gitSetupDirectory(input: {
  readonly db: DatabaseReader;
  readonly sessionToken: string;
}): Promise<Directory | null> {
  const { db, sessionToken } = input;
  const session = await resolveSession(db, sessionToken);
  if (!session || !(await db.get(session.accountId))) return null;
  const memberships = await db.query("organizationMemberships")
    .withIndex("by_account", (q) => q.eq("accountId", session.accountId)).collect();
  const members: Member[] = [];
  const names = new Set<string>();
  for (const { organizationId, role, _id } of memberships) {
    const organization = await db.get(organizationId);
    const server = organization?.convexServer;
    if (!organization || names.has(organization.name) || server?.hosting !== "managed" ||
        !/^https:\/\/[a-z0-9-]+\.convex\.cloud$/.test(server.url)) return null;
    names.add(organization.name);
    members.push({
      organizationId, organization: organization.name, membershipId: _id, role,
      deployment: { team: server.team, url: server.url },
    });
  }
  return { accountId: session.accountId, sessionId: session._id, members };
}

interface Target {
  readonly host: string;
  readonly id: string;
}

/**
 * Proposal for the internal projection of a Git host resource provider read. No Convex route.
 * The adapter must verify the managed deployment, current member and grants at the source. Only
 * an exhaustive check of this organization's connections can return noMatch. A repository get,
 * a CI pin or an absent deployment registration cannot establish either answer.
 */
export interface GitSetupSource {
  directory(): Effect.Effect<Directory | null, unknown>;
  ownership(input: {
    readonly accountId: Id<"accounts">;
    readonly member: Member;
    readonly target: Target;
  }): Effect.Effect<unknown, unknown>;
}

export class GitSetup extends Context.Service<GitSetup, GitSetupSource>()("server/GitSetup") {}

const identifier = Schema.String.check(Schema.isPattern(/^[!-~]+$/));
const mountedConnection = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]+:[A-Za-z0-9_-]+$/));
const scope = { accountId: identifier, organizationId: identifier, host: identifier, id: identifier };
const evidence = Schema.decodeUnknownOption(Schema.Union([
  Schema.Struct({ ...scope, status: Schema.Literal("noMatch") }),
  Schema.Struct({
    ...scope, status: Schema.Literal("owned"), immutableId: identifier, ownerImmutableId: identifier,
    connections: Schema.Array(mountedConnection),
  }),
]), { onExcessProperty: "error" });

/** Internal only. The deployment and membership bind a subsequent check to the original tenant. */
interface Match extends Target {
  readonly immutableId: string;
  readonly ownerImmutableId: string;
  readonly member: Member;
  readonly connectionId: string;
}

const unavailable = "Git repository ownership could not be confirmed.";
const currentDirectory = (source: GitSetupSource) => pipe(source.directory(), Effect.mapError(() => unavailable));

/** One batch for setup only. Never use a match as authority to sign, fetch or push. */
export const gitSetupMatches = (repositories: readonly Target[]) => readGitSetup({ repositories });

/** A changed selection fails even if some other organization or connection now has access. */
export const recheckGitSetupMatch = (selected: Match) => Effect.gen(function* () {
  const matches = yield* readGitSetup({ repositories: [selected], selected });
  const current = matches.find((match) => Equal.equals(match, selected));
  if (!current) return yield* Effect.fail(unavailable);
  return current;
});

const readGitSetup = (input: { repositories: readonly Target[]; selected?: Match }) => Effect.gen(function* () {
  const source = yield* GitSetup;
  const directory = yield* currentDirectory(source);
  if (!directory) return yield* Effect.fail(unavailable);

  const targets = new Map<string, Target>();
  for (const { host, id } of input.repositories) {
    const parsed = gitHost.resourceTypes.repository.id.parse(id);
    if (!parsed || !/^[a-z0-9]+(?:[.-][a-z0-9]+)*$/.test(host)) return yield* Effect.fail(unavailable);
    targets.set(JSON.stringify({ host, id: parsed.id }), { host, id: parsed.id });
  }

  const matches: Match[] = [];
  const names = new Map<string, string>();
  for (const target of targets.values()) {
    const { host, id } = target;
    let pin: Pick<Match, "immutableId" | "ownerImmutableId"> | undefined;
    for (const member of directory.members) {
      if (input.selected && !Equal.equals(member, input.selected.member)) continue;
      const answer = yield* pipe(
        source.ownership({ accountId: directory.accountId, member, target }),
        Effect.mapError(() => unavailable),
        Effect.map(evidence),
      );
      if (Option.isNone(answer)) return yield* Effect.fail(unavailable);
      const proof = answer.value;
      if (proof.accountId !== directory.accountId || proof.organizationId !== member.organizationId ||
          proof.host !== host || proof.id !== id) return yield* Effect.fail(unavailable);
      if (proof.status === "noMatch") continue;

      const { immutableId, ownerImmutableId, connections } = proof;
      const key = JSON.stringify({ host, immutableId });
      if (connections.length === 0 || (names.has(key) && names.get(key) !== id) ||
          (pin && (pin.immutableId !== immutableId || pin.ownerImmutableId !== ownerImmutableId))) {
        return yield* Effect.fail(unavailable);
      }
      names.set(key, id);
      pin = { immutableId, ownerImmutableId };
      for (const connectionId of new Set(connections)) {
        matches.push({ host, id, ...pin, member, connectionId });
      }
    }
  }
  if (!Equal.equals(directory, yield* currentDirectory(source))) return yield* Effect.fail(unavailable);
  return matches;
});
