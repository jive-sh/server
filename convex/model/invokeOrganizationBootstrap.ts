import { Option, Schema } from "effect";
import { components } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import type { ActionCtx } from "../_generated/server";

const BootstrapCompute = Schema.Struct({
  organization: Schema.NonEmptyString,
  connection: Schema.NonEmptyString,
  holder: Schema.NonEmptyString,
  pool: Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]*$/)),
  image: Schema.String.check(Schema.isPattern(/^[a-z0-9./_-]+@sha256:[a-f0-9]{64}$/)),
  abstractVersion: Schema.String.check(Schema.isPattern(/^\d+\.\d+\.\d+$/)),
});
type BootstrapCompute = typeof BootstrapCompute.Type;

/** The compute this deployment names in `ORGANIZATION_BOOTSTRAP_COMPUTE`; none while it names none it can use, which blocks every bootstrap. */
export const bootstrapCompute = (): Option.Option<BootstrapCompute> =>
  Option.flatMap(Option.fromUndefinedOr(process.env["ORGANIZATION_BOOTSTRAP_COMPUTE"]), Schema.decodeUnknownOption(Schema.fromJsonString(BootstrapCompute)));

interface BootstrapInvocation {
  readonly organizationId: Id<"organizations">;
  readonly organizationName: string;
  readonly deploymentUrl: string;
  readonly deployKey: string;
  readonly sessionSyncSecret?: string;
  readonly creatorAccountId?: Id<"accounts">;
  readonly compute: BootstrapCompute;
}

/**
 * Starts the pinned template package in a Bun image through Jive's scoped compute grant.
 * The image must only deploy to an empty target and refuse a concurrent change at commit.
 * The connector passes this environment in user-data, so this accepts only a short-lived managed deploy key.
 */
export function invokeOrganizationBootstrap(ctx: Pick<ActionCtx, "runAction">, input: BootstrapInvocation) {
  const { compute, organizationId, organizationName, deploymentUrl, deployKey, sessionSyncSecret, creatorAccountId } = input;
  return ctx.runAction(components.computeDigitalOcean.workers.create, {
    connection: compute.connection,
    caller: { organization: compute.organization, holder: compute.holder },
    spec: {
      pool: compute.pool,
      name: `org-${organizationId}`,
      image: compute.image,
      command: [
        "sh",
        "-ceu",
        [
          'cd "$(mktemp -d)"',
          "printf '{ \"private\": true }\\n' > package.json",
          'bun add --exact --ignore-scripts "jive-abstract-organization@$JIVE_BOOTSTRAP_ABSTRACT_VERSION"',
          'exec ./node_modules/.bin/jive-organization bootstrap "$JIVE_BOOTSTRAP_ORGANIZATION_NAME" managed "$CONVEX_URL" ./node_modules/jive-abstract-organization',
        ].join("\n"),
      ],
      environment: {
        JIVE_BOOTSTRAP_ORGANIZATION_ID: organizationId,
        JIVE_BOOTSTRAP_ORGANIZATION_NAME: organizationName,
        JIVE_BOOTSTRAP_ABSTRACT_VERSION: compute.abstractVersion,
        JIVE_BOOTSTRAP_REQUIRE_EMPTY_DEPLOYMENT: "1",
        ...(sessionSyncSecret !== undefined ? { JIVE_SESSION_SYNC_SECRET: sessionSyncSecret } : {}),
        ...(creatorAccountId !== undefined ? { JIVE_BOOTSTRAP_CREATOR_ACCOUNT_ID: creatorAccountId } : {}),
        CONVEX_URL: deploymentUrl,
        CONVEX_DEPLOY_KEY: deployKey,
      },
      cpus: 1,
      memoryGib: 2,
      filesystems: [],
      network: { kind: "internet" },
      timeoutSeconds: 900,
    },
  });
}
