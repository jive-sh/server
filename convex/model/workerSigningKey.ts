import { Effect, Option, Schema, pipe } from "effect";
import { JIVE_TOKEN_ISSUER, signEs256Jwt } from "./es256Jwt";
import { open, type ConnectionKey } from "./sealing";

const WorkerSigningKey = Schema.Struct({
  organization: Schema.String,
  keyId: Schema.String,
  keyVersion: Schema.Number,
  sealed: Schema.String,
  publicKey: Schema.Struct({
    kty: Schema.Literal("EC"),
    crv: Schema.Literal("P-256"),
    x: Schema.String,
    y: Schema.String,
    alg: Schema.Literal("ES256"),
    use: Schema.Literal("sig"),
    kid: Schema.String,
  }),
});
export type WorkerSigningKey = typeof WorkerSigningKey.Type;

/** What `accountKeys.workerSigningKeys.active` answers, which declares no type of its own: the key, or null for none. */
export const decodeActiveKey = Schema.decodeUnknownSync(Schema.OptionFromNullOr(WorkerSigningKey));

const SealedKey = Schema.fromJsonString(Schema.Struct({ organization: Schema.String, keyId: Schema.String, privateKey: Schema.String }));

/** Signs only worker claims supplied by the server after authorizing the caller and device. */
export const signWorkerToken = (input: {
  readonly maybeActiveKey: Option.Option<WorkerSigningKey>;
  readonly sealingKey: ConnectionKey;
  readonly organization: string;
  readonly account: string;
  readonly device: string;
  readonly deviceName: string;
  readonly purpose: "work" | "intake";
  readonly now: number;
  readonly sessionExpiresAt: number;
}) =>
  Effect.gen(function* () {
    const { sealingKey, organization, device, deviceName, purpose } = input;
    const activeKey = yield* pipe(
      input.maybeActiveKey,
      Option.filter((key) => key.organization === organization && key.keyVersion === sealingKey.version),
      Option.match({ onNone: () => Effect.fail(new Error("No active worker signing key for this organization")), onSome: Effect.succeed }),
    );
    const payload = yield* open(sealingKey, activeKey.sealed);
    const iat = Math.floor(input.now / 1000);
    const exp = Math.min(iat + 600, Math.floor(input.sessionExpiresAt / 1000));
    if (exp <= iat) return yield* Effect.fail(new Error("Worker session expired"));
    const workflows = purpose === "work" ? ["skillRefinement", "skillRefinementRetries"] : ["skillRefinement"];
    const claims = {
      iss: JIVE_TOKEN_ISSUER,
      aud: "jive-organization:" + organization,
      sub: input.account,
      iat,
      exp,
      organization,
      device,
      deviceName,
      purpose,
      workflows,
    };
    return yield* Effect.tryPromise({
      try: async () => {
        const stored = Schema.decodeUnknownSync(SealedKey)(payload);
        if (stored.organization !== organization || stored.keyId !== activeKey.keyId) throw new Error("Worker signing key does not match its record");
        const token = await signEs256Jwt({ privateKey: stored.privateKey, keyId: activeKey.keyId, typ: "JWT", claims });
        return { token, expiresAt: exp * 1000 };
      },
      catch: () => new Error("Worker token could not be signed"),
    });
  });
