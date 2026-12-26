"use node";

import { posix } from "node:path";
import { Array as Arr, Option, Schema } from "effect";
import ts from "typescript";
import type { PublishedWorkflowMetadata } from "./workflowCatalog";

type Workflows = Extract<PublishedWorkflowMetadata, { status: "ready" }>["workflows"];
const GENERATED = "package/src/generated";
const unsupported = () => new Error("unsupported published workflow definition");
const invalid = (): never => {
  throw unsupported();
};
/** The value, which a definition this server can read always has. */
const required = <A>(maybeValue: Option.Option<A>): A => Option.getOrThrowWith(maybeValue, unsupported);

function unwrapped(expression: ts.Expression): ts.Expression {
  while (
    ts.isParenthesizedExpression(expression) ||
    ts.isAsExpression(expression) ||
    ts.isSatisfiesExpression(expression) ||
    ts.isTypeAssertionExpression(expression)
  ) {
    expression = expression.expression;
  }
  return expression;
}

function variable(source: ts.SourceFile, name: string): ts.Expression {
  for (const statement of source.statements) {
    if (!ts.isVariableStatement(statement) || !(statement.declarationList.flags & ts.NodeFlags.Const)) continue;
    for (const declaration of statement.declarationList.declarations) {
      const maybeInitializer = Option.fromUndefinedOr(declaration.initializer);
      if (ts.isIdentifier(declaration.name) && declaration.name.text === name && Option.isSome(maybeInitializer)) return unwrapped(maybeInitializer.value);
    }
  }
  return invalid();
}

/** A property's name when it is written as an identifier or a string; none for a computed one, and for a spread, which has none. */
const writtenName = (property: ts.ObjectLiteralElementLike): Option.Option<string> =>
  Option.flatMap(Option.fromUndefinedOr(property.name), (name) => (ts.isIdentifier(name) || ts.isStringLiteral(name) ? Option.some(name.text) : Option.none()));

function properties(expression: ts.Expression, source: ts.SourceFile, budget: { remaining: number }, depth = 0): Map<string, ts.Expression> {
  if (depth > 15 || --budget.remaining < 0) return invalid();
  expression = unwrapped(expression);
  if (ts.isIdentifier(expression)) return properties(variable(source, expression.text), source, budget, depth + 1);
  if (!ts.isObjectLiteralExpression(expression)) return invalid();
  const fields = new Map<string, ts.Expression>();
  for (const property of expression.properties) {
    if (--budget.remaining < 0) return invalid();
    if (ts.isSpreadAssignment(property)) {
      for (const [name, value] of properties(property.expression, source, budget, depth + 1)) fields.set(name, value);
    } else if (ts.isShorthandPropertyAssignment(property)) {
      fields.set(property.name.text, property.name);
    } else {
      const name = required(writtenName(property));
      if (ts.isPropertyAssignment(property)) fields.set(name, property.initializer);
      else if (name === "resources" || name === "provider" || name === "type") return invalid();
    }
  }
  return fields;
}

function string(expression: ts.Expression, source: ts.SourceFile): string {
  for (let index = 0; index < 15; index++) {
    expression = unwrapped(expression);
    if (ts.isStringLiteralLike(expression) && expression.text.length > 0 && expression.text.length <= 256) return expression.text;
    if (!ts.isIdentifier(expression)) break;
    expression = variable(source, expression.text);
  }
  return invalid();
}

function importOf(source: ts.SourceFile, local: string) {
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    const maybeBindings = Option.flatMapNullishOr(Option.fromUndefinedOr(statement.importClause), (clause) => clause.namedBindings);
    if (Option.isNone(maybeBindings) || !ts.isNamedImports(maybeBindings.value)) continue;
    for (const named of maybeBindings.value.elements) {
      if (named.name.text !== local) continue;
      const exported = Option.getOrElse(Option.fromUndefinedOr(named.propertyName), () => named.name);
      return { file: statement.moduleSpecifier.text, name: exported.text };
    }
  }
  return invalid();
}

/** What TypeScript found wrong while parsing a file, which it keeps on the file and leaves out of its declared type. */
const ParsedFile = Schema.Struct({ parseDiagnostics: Schema.OptionFromOptionalKey(Schema.Array(Schema.Unknown)) });
const hasSyntaxErrors = (source: ts.SourceFile): boolean =>
  Option.exists(Schema.decodeUnknownSync(ParsedFile)(source).parseDiagnostics, (diagnostics) => diagnostics.length > 0);

/** Reads the compiler's generated export list, generated Workflow.make call and its settings import as source data. */
export function publishedWorkflows(files: ReadonlyMap<string, Uint8Array>): Workflows {
  const parsed = new Map<string, ts.SourceFile>();
  const parse = (path: string): ts.SourceFile => {
    const content = required(Option.filter(Option.fromUndefinedOr(files.get(path)), ({ length }) => length <= 256_000));
    const source = ts.createSourceFile(path, new TextDecoder("utf-8", { fatal: true }).decode(content), ts.ScriptTarget.Latest, false, ts.ScriptKind.TS);
    if (hasSyntaxErrors(source)) return invalid();
    parsed.set(path, source);
    return source;
  };
  const sourceAt = (path: string) => Option.getOrElse(Option.fromUndefinedOr(parsed.get(path)), () => parse(path));
  const index = sourceAt(GENERATED + "/workflows.ts");
  const exports = variable(index, "workflows");
  if (!ts.isArrayLiteralExpression(exports) || exports.elements.length === 0 || exports.elements.length > 100) return invalid();
  const names = new Set<string>();
  const budget = { remaining: 5000 };
  let remainingResources = 250;
  return exports.elements.map((entry) => {
    if (!ts.isIdentifier(entry)) return invalid();
    const exported = importOf(index, entry.text);
    if (!/^\.\/[A-Za-z_$][\w$]*$/.test(exported.file) || exported.name.length > 256) return invalid();
    const definition = sourceAt(posix.join(GENERATED, exported.file + ".ts"));
    const make = variable(definition, exported.name);
    if (
      !ts.isCallExpression(make) ||
      !ts.isPropertyAccessExpression(make.expression) ||
      !ts.isIdentifier(make.expression.expression) ||
      make.expression.expression.text !== "Workflow" ||
      make.expression.name.text !== "make" ||
      make.arguments.length !== 1
    )
      return invalid();
    const config = required(Arr.head(make.arguments));
    if (!ts.isObjectLiteralExpression(config)) return invalid();
    const nameField = required(
      Arr.findFirst(
        config.properties,
        (field): field is ts.PropertyAssignment => ts.isPropertyAssignment(field) && ts.isIdentifier(field.name) && field.name.text === "name",
      ),
    );
    const name = string(nameField.initializer, definition);
    if (name !== exported.name || names.has(name)) return invalid();
    names.add(name);
    const spreads = config.properties.filter(ts.isSpreadAssignment);
    const { expression: spread } = required(Arr.head(spreads));
    if (spreads.length !== 1 || !ts.isIdentifier(spread)) return invalid();
    const isUnsupported = (field: ts.PropertyName) => !ts.isIdentifier(field) || field.text === "resources";
    if (config.properties.some((property) => Option.exists(Option.fromUndefinedOr(property.name), isUnsupported))) return invalid();
    const settings = importOf(definition, spread.text);
    if (!settings.file.startsWith("../")) return invalid();
    const path = posix.join(GENERATED, settings.file + ".ts");
    if (!path.startsWith("package/src/")) return invalid();
    const source = sourceAt(path);
    const maybeDeclaration = Option.fromUndefinedOr(properties(variable(source, settings.name), source, budget).get("resources"));
    if (Option.isNone(maybeDeclaration)) return { name, resources: [] };
    const resources = properties(maybeDeclaration.value, source, budget);
    remainingResources -= resources.size;
    if (remainingResources < 0) return invalid();
    return {
      name,
      resources: [...resources].map(([name, expression]) => {
        if (name.length === 0 || name.length > 256) return invalid();
        const fields = properties(expression, source, budget);
        const fieldNamed = (field: string) => string(required(Option.fromUndefinedOr(fields.get(field))), source);
        return { name, provider: fieldNamed("provider"), type: fieldNamed("type") };
      }),
    };
  });
}
