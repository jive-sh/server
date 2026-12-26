import { v, type Infer } from "convex/values";
import { Option, Record, Schema } from "effect";

const input = v.object({
  name: v.string(),
  input: v.union(v.object({ _tag: v.literal("FreeText") }), v.object({ _tag: v.literal("Choice"), options: v.array(v.string()) })),
});
const stepKind = v.union(v.literal("device-code"), v.literal("oauth-pkce"), v.literal("done"));
export const connectDeclaration = v.object({ inputs: v.array(input), steps: v.array(v.object({ kind: stepKind })) });
export type ConnectDeclaration = Infer<typeof connectDeclaration>;
/** `connectDeclaration` as a schema, for an answer that has a declaration or null. */
export const ConnectDeclarationJson: Schema.Codec<ConnectDeclaration> = Schema.Struct({
  inputs: Schema.mutable(
    Schema.Array(
      Schema.Struct({
        name: Schema.String,
        input: Schema.Union([
          Schema.Struct({ _tag: Schema.Literal("FreeText") }),
          Schema.Struct({ _tag: Schema.Literal("Choice"), options: Schema.mutable(Schema.Array(Schema.String)) }),
        ]),
      }),
    ),
  ),
  steps: Schema.mutable(Schema.Array(Schema.Struct({ kind: Schema.Literals(["device-code", "oauth-pkce", "done"]) }))),
});

const deviceStep = v.object({
  kind: v.literal("device-code"),
  verificationUrl: v.string(),
  verificationUrlComplete: v.optional(v.string()),
  userCode: v.string(),
  expiresAt: v.number(),
  pollAfterMs: v.number(),
});
const oauthStep = v.object({
  kind: v.literal("oauth-pkce"),
  authorizationUrl: v.string(),
  expiresAt: v.number(),
  pollAfterMs: v.number(),
});
export const signInRefusal = v.object({ status: v.literal("refused"), reason: v.string() });
export const signInResult = v.union(
  v.object({ status: v.literal("waiting"), requestId: v.string(), step: v.union(deviceStep, oauthStep) }),
  v.object({ status: v.literal("completed"), step: v.object({ kind: v.literal("done"), connectionId: v.string() }) }),
  signInRefusal,
);
export type SignInResult = Infer<typeof signInResult>;
export type SignInRefusal = Infer<typeof signInRefusal>;
export const connectorInputs = v.record(v.string(), v.string());
export const unavailable: SignInRefusal = { status: "refused", reason: "This connector sign-in is unavailable." };
export const expired: SignInRefusal = { status: "refused", reason: "This connector sign-in expired. Start it again." };

export function validConnectorInputs(declaration: ConnectDeclaration, values: Readonly<Record<string, string>>): boolean {
  return (
    Object.keys(values).length === declaration.inputs.length &&
    declaration.inputs.every(({ name, input: field }) =>
      Option.exists(Record.get(values, name), (value) => value.length <= 2048 && (field._tag === "FreeText" || field.options.includes(value))),
    )
  );
}
