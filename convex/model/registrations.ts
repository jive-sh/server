import { Option } from "effect";

/**
 * Registered organization names reserved by Jive so no person creates or rebinds one under the same name.
 */

export interface Registration {
  readonly organizationName: string;
  readonly githubOwner: Option.Option<{ readonly id: string; readonly login: string }>;
  readonly repositories: ReadonlyArray<{ readonly repositoryId: string; readonly repositoryOwnerId: string; readonly owner: string; readonly name: string }>;
}

/** Whether a deploy registers the organization of that name, so no person may make or rebind one. */
export const isRegisteredName = (name: string): boolean => REGISTRATIONS.some(({ organizationName }) => organizationName === name);

export const REGISTRATIONS: ReadonlyArray<Registration> = [
  {
    organizationName: "open-empires",
    githubOwner: Option.none(),
    repositories: [{ repositoryId: "1475377365", repositoryOwnerId: "262308468", owner: "open-empires", name: "open-empires-organization" }],
  },
  {
    organizationName: "jive-sh",
    githubOwner: Option.some({ id: "214628231", login: "jive-sh" }),
    repositories: [],
  },
];
