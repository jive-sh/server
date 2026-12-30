"use node";

import { posix } from "node:path";
import { Option, Schema } from "effect";
import ts from "typescript";
import type { CompletionField } from "./completionIndex";

const identifier = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127}$/));
const word = Schema.NonEmptyString.check(Schema.isMaxLength(256), Schema.isPattern(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+$/u));
const declaration = Schema.Struct({
  inputs: Schema.Array(
    Schema.Struct({
      name: identifier,
      input: Schema.Union([Schema.TaggedStruct("FreeText", {}), Schema.TaggedStruct("Choice", { options: Schema.Array(word).check(Schema.isMaxLength(512)) })]),
    }),
  ).check(Schema.isMaxLength(256)),
});
const option = Schema.Struct({ id: identifier, declaration });
const signIn = Schema.Union([
  Schema.TaggedStruct("Offered", { declaration }),
  Schema.TaggedStruct("Options", { options: Schema.Array(option).check(Schema.isMaxLength(128)) }),
]);
const decodeIdentity = Schema.decodeUnknownOption(Schema.Struct({ signIn: Schema.optionalKey(signIn), connect: Schema.optionalKey(declaration) }));
const fields = new Set(["signIn", "connect", "_tag", "declaration", "options", "id", "inputs", "input", "name"]);

/**
 * Read just the connector identity's sign-in data. An npm package never runs in the indexer.
 * Only follow literal constants and relative named imports inside this archive, under a shared work budget.
 */
export function publishedConnectMethods(files: ReadonlyMap<string, Uint8Array>): Array<{ id: string; inputs: CompletionField[] }> {
  const sources = new Map<string, ts.SourceFile>();
  let budget = 4096;
  const sourceOf = (file: string) => {
    if (!file.startsWith("package/src/") || !files.has(file)) return Option.none<ts.SourceFile>();
    const maybeCached = Option.fromUndefinedOr(sources.get(file));
    if (Option.isSome(maybeCached)) return maybeCached;
    const bytes = Option.getOrThrow(Option.fromUndefinedOr(files.get(file)));
    if (sources.size >= 12 || bytes.length > 128_000) return Option.none<ts.SourceFile>();
    const source = ts.createSourceFile(file, new TextDecoder().decode(bytes), ts.ScriptTarget.Latest);
    sources.set(file, source);
    return Option.some(source);
  };

  const read = (node: ts.Expression, source: ts.SourceFile, depth: number): unknown => {
    if (--budget < 0 || depth > 24) throw new Error("Connector identity exceeds the catalog limit");
    const next = (expr: ts.Expression) => read(expr, source, depth + 1);
    if (ts.isAsExpression(node) || ts.isParenthesizedExpression(node) || ts.isSatisfiesExpression(node)) return next(node.expression);
    if (ts.isStringLiteralLike(node)) return node.text;
    if (ts.isArrayLiteralExpression(node)) return node.elements.map(next);
    if (ts.isObjectLiteralExpression(node)) {
      const result = new Map<string, unknown>();
      for (const property of node.properties) {
        if (ts.isSpreadAssignment(property)) return false;
        const name = property.name;
        if (!ts.isIdentifier(name) && !ts.isStringLiteral(name)) return false;
        if (!fields.has(name.text)) continue;
        if (ts.isPropertyAssignment(property)) result.set(name.text, next(property.initializer));
        else if (ts.isShorthandPropertyAssignment(property)) result.set(name.text, next(property.name));
      }
      return Object.fromEntries(result);
    }
    if (ts.isIdentifier(node)) return constant(source, node.text, depth + 1);
    return false;
  };

  function constant(source: ts.SourceFile, name: string, depth: number): unknown {
    if (--budget < 0 || depth > 24) throw new Error("Circular or excessive connector identity references");
    for (const statement of source.statements) {
      if (ts.isVariableStatement(statement) && statement.declarationList.flags & ts.NodeFlags.Const) {
        for (const item of statement.declarationList.declarations) {
          const maybeInitializer = Option.fromUndefinedOr(item.initializer);
          if (ts.isIdentifier(item.name) && item.name.text === name && Option.isSome(maybeInitializer)) return read(maybeInitializer.value, source, depth + 1);
        }
      }
      if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
      const path = statement.moduleSpecifier.text;
      const maybeBindings = Option.flatMapNullishOr(Option.fromUndefinedOr(statement.importClause), (clause) => clause.namedBindings);
      if (!path.startsWith(".") || Option.isNone(maybeBindings) || !ts.isNamedImports(maybeBindings.value)) continue;
      for (const item of maybeBindings.value.elements) {
        if (item.name.text !== name) continue;
        const maybeImported = sourceOf(posix.join(posix.dirname(source.fileName), path.replace(/\.[jt]s$/, "") + ".ts"));
        if (Option.isSome(maybeImported))
          return constant(maybeImported.value, Option.getOrElse(Option.fromUndefinedOr(item.propertyName), () => item.name).text, depth + 1);
      }
    }
    return false;
  }

  const maybeIdentity = sourceOf("package/src/identity.ts");
  if (Option.isNone(maybeIdentity)) return [];
  for (const statement of maybeIdentity.value.statements) {
    if (!ts.isVariableStatement(statement) || !(statement.declarationList.flags & ts.NodeFlags.Const)) continue;
    for (const item of statement.declarationList.declarations) {
      const maybeInitializer = Option.fromUndefinedOr(item.initializer);
      if (Option.isNone(maybeInitializer) || !ts.isIdentifier(item.name) || !/identity$/i.test(item.name.text)) continue;
      const maybeDecoded = decodeIdentity(read(maybeInitializer.value, maybeIdentity.value, 0));
      if (Option.isNone(maybeDecoded)) continue;
      const methods = Option.match(Option.fromUndefinedOr(maybeDecoded.value.signIn), {
        onNone: () => Option.toArray(Option.map(Option.fromUndefinedOr(maybeDecoded.value.connect), (declaration) => ({ id: "default", declaration }))),
        onSome: (method) => (method._tag === "Options" ? method.options : [{ id: "default", declaration: method.declaration }]),
      });
      return methods.map(({ id, declaration }) => ({
        id,
        inputs: declaration.inputs.map(({ name, input }) => ({
          name,
          input: input._tag === "Choice" ? { _tag: "Choice", options: [...input.options] } : input,
        })),
      }));
    }
  }
  return [];
}
