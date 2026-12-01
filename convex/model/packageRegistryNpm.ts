import { Effect, Option, Result, Schema, SchemaIssue, pipe } from "effect";
import validateNpmPackageName from "validate-npm-package-name";
import { components } from "../_generated/api";
import type { ProvisionResult, ResourceImplementation } from "./resourceKinds";

/**
 * jive-resource-connector-package-registry-npm, the `connector-package-registry` implementation installed here as
 * `packageRegistryNpm`. The organization's npm account comes from `accountKeys`, which holds its sealed token; the
 * connector stores no credential, so it is passed on every call.
 *
 * The caller's repository, workflow and environment are the ones npm's trusted publisher is registered for: a deploy
 * job's own, or the pipeline a person named, which is the one that publishes. Neither is handed the token.
 */

const PackageInstance = Schema.Struct({ packageName: Schema.NonEmptyString });
const formatIssue = SchemaIssue.makeFormatterDefault();

export const packageRegistryNpm: ResourceImplementation = {
  packageName: "jive-resource-connector-package-registry-npm",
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
    const account = await ctx.runAction(components.accountKeys.npmConnection.token, { organizationId: caller.organizationId });
    if (account === null) return { status: "refused", reason: `the organization ${organizationName} has not connected an npm account to Jive` };
    const result = await ctx.runAction(components.packageRegistryNpm.resource.ensureInstance, {
      instance: { packageName },
      caller: {
        codeRepository: { id: caller.codeRepositoryId, owner: caller.repository.owner, name: caller.repository.name },
        environment: caller.maybeEnvironment.value,
        workflowFile: caller.workflowFile,
      },
      account,
    });
    // The public `personNeeded` is the page a person opens; where npm hands the answer to a program (`resultUrl`) stays here.
    return result.status === "personNeeded" ? { status: "personNeeded", reason: result.reason, url: result.url } : result;
  },
};
