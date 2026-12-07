import { Effect, Option, Result, Schema, SchemaIssue, pipe } from "effect";
import { npmBlob } from "jive-connector-package-registry-npm";
import validateNpmPackageName from "validate-npm-package-name";
import { components } from "../_generated/api";
import type { ProvisionResult, ResourceImplementation } from "./resourceKinds";

/**
 * The `connector-package-registry` implementation, jive-connector-package-registry-npm, installed here as
 * `packageRegistryNpm`. Its package name is stored in the organization's provisioning configuration.
 *
 * Browser sign-in stores the npm session directly in `packageRegistryNpm`. Organizations with existing credentials still
 * connect with the current key from `accountKeys` and never revoke that key here. The package binding decides whether a
 * repository can provision the requested name.
 *
 * The caller's repository, workflow and environment are the ones npm's trusted publisher is registered for: a deploy
 * job's own, or the pipeline a person named, which is the one that publishes. Neither is handed the token.
 */

const PackageInstance = Schema.Struct({ packageName: Schema.NonEmptyString });
const formatIssue = SchemaIssue.makeFormatterDefault();

export const packageRegistryNpm: ResourceImplementation = {
  packageName: "jive-connector-package-registry-npm",
  async ensureInstance(ctx, { instance, caller, organizationName }): Promise<ProvisionResult> {
    const decoded = await Effect.runPromise(Effect.result(pipe(Schema.decodeUnknownEffect(PackageInstance)(instance), Effect.mapError((e) => formatIssue(e.issue)))));
    if (Result.isFailure(decoded)) {
      return { status: "refused", reason: `a connector-package-registry instance is { packageName }: ${decoded.failure}` };
    }
    const { packageName } = decoded.success;
    // The connector binds a package to its repository by this name and puts it in npm's URLs, where another spelling
    // (`@acme%2fsite`, `@acme/x/../@acme%2fsite`) reaches a package bound to another repository.
    if (!validateNpmPackageName(packageName).validForNewPackages) {
      return { status: "refused", reason: `${JSON.stringify(packageName)} isn't a name npm gives a new package` };
    }
    // Never left out: npm reads a trusted publisher with no environment as one that admits every job.
    if (Option.isNone(caller.maybeEnvironment)) {
      return { status: "refused", reason: "npm's trusted publisher is registered for a GitHub Actions environment; name the one the pipeline publishes from" };
    }
    const npm = components.packageRegistryNpm;
    const organization = caller.organizationId;
    const holder = `repository:${caller.codeRepositoryId}`;
    const account = await ctx.runAction(components.accountKeys.npmConnection.token, { organizationId: organization });
    if (account === null && (await ctx.runQuery(components.accountKeys.npmConnection.status, { organizationId: organization })).hasToken) {
      return { status: "refused", reason: "Jive could not open the organization's existing npm connection" };
    }
    const passkeyId = account?.passkeyId ?? (await ctx.runQuery(components.accountKeys.orgKeychain.lookup, { organizationId: organization, rpId: "www.npmjs.com" }))?.passkeyId;
    if (passkeyId !== undefined) await ctx.runMutation(npm.passkeyReference.note, { organization, passkeyId });
    const connected = account === null
      ? await ctx.runQuery(npm.connection.ofOrganization, { organization })
      : await ctx.runAction(npm.connection.connect, { organization, reach: ["*"], blob: npmBlob({ token: account.token, endable: false, ...(passkeyId === undefined ? {} : { passkeyId }) }) });
    if (connected.status === "refused") return { status: "refused", reason: connected.reason };
    if (connected.status === "missing") return { status: "refused", reason: `the organization ${organizationName} has not connected an npm account to Jive` };
    const { connection } = connected;
    if (account === null) {
      const session = await ctx.runQuery(npm.connection.status, { organization, connection });
      if (session.status !== "connected" || (session.expiresAt !== null && session.expiresAt <= Date.now())) {
        return { status: "refused", reason: "This npm session expired. Reconnect npm in Jive." };
      }
    }
    await ctx.runMutation(npm.connection.allow, { connection, organization, holder, grants: [{ resourceType: "package", instance: "*", permission: "publish" }] });
    const created = await ctx.runAction(npm.packages.create, {
      connection,
      caller: { holder, organization },
      spec: {
        name: packageName,
        access: "public",
        publishers: [{ repository: { owner: caller.repository.owner, name: caller.repository.name }, workflowFile: caller.workflowFile, environment: caller.maybeEnvironment.value }],
      },
    });
    if (created.status !== "ready") return created;
    const instanceId = await ctx.runQuery(npm.resource.instanceId, { packageName });
    if (instanceId === null) throw new Error(`${packageName} was provisioned and has no row`);
    return { status: "ready", instanceId, instance: { packageName } };
  },
};
