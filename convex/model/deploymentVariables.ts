import { Option, String as Str, pipe } from "effect";

/** A variable of this deployment, trimmed; none when it is unset or blank. */
export const deploymentVariable = (name: string): Option.Option<string> =>
  pipe(Option.fromUndefinedOr(process.env[name]), Option.map(Str.trim), Option.filter(Str.isNonEmpty));

/** Jive's Convex team, which holds every managed organization's server; none on a deployment that names no team. */
export const convexTeam = (): Option.Option<number> =>
  pipe(
    deploymentVariable("CONVEX_TEAM_ID"),
    Option.map(Number),
    Option.filter((team) => Number.isInteger(team) && team > 0),
  );

/** That team's access token. */
export const convexTeamAccessToken = (): Option.Option<string> => deploymentVariable("CONVEX_TEAM_ACCESS_TOKEN");

/** Shared bearer secret authenticating `@jive-sh/edge` internal origin lookups (`GET /internal/org-origin`). */
export const edgeInternalToken = (): Option.Option<string> => deploymentVariable("EDGE_INTERNAL_TOKEN");

/** Whether periodic npm package and workflow catalog indexing has been offloaded from Convex crons. */
export const isConvexPackageIndexerDisabled = (): boolean => Option.contains(deploymentVariable("DISABLE_CONVEX_PACKAGE_INDEXER"), "true");
