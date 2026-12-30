"use node";

import { posix } from "node:path";
import { Array as Arr, Option, Schema } from "effect";
import ts from "typescript";
import { publicInputs, type CompletionField } from "./completionIndex";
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

/** Follow a local const or a direct named import within the archive. Never resolve a dependency or execute an initializer. */
function declaration(expression: ts.Expression, source: ts.SourceFile, sourceAt: (path: string) => ts.SourceFile) {
  expression = unwrapped(expression);
  if (!ts.isIdentifier(expression)) return { expression, source };
  try {
    return { expression: variable(source, expression.text), source };
  } catch {
    const imported = importOf(source, expression.text);
    if (!imported.file.startsWith(".")) return invalid();
    const path = posix.join(posix.dirname(source.fileName), imported.file + ".ts");
    if (!path.startsWith("package/src/")) return invalid();
    const module = sourceAt(path);
    return { expression: variable(module, imported.name), source: module };
  }
}

function schemaInput(value: ts.Expression, source: ts.SourceFile, depth = 0): CompletionField["input"] {
  if (depth > 12) return invalid();
  const nested = (expression: ts.Expression) => schemaInput(expression, source, depth + 1);
  value = unwrapped(value);
  if (ts.isIdentifier(value)) return nested(variable(source, value.text));
  if (ts.isPropertyAccessExpression(value)) {
    switch (value.name.text) {
      case "NonEmptyString":
      case "String":
        return { _tag: "FreeText" };
      case "Boolean":
        return { _tag: "Boolean" };
      case "Int":
      case "Finite":
      case "Number":
        return { _tag: "Number" };
    }
  }
  if (ts.isCallExpression(value)) {
    const callee = value.expression;
    if (ts.isPropertyAccessExpression(callee)) {
      const method = callee.name.text;
      if (method === "pipe" || method === "check") return nested(callee.expression);
      if (["OptionFromOptionalKey", "OptionFromNullOr", "optional", "optionalKey", "NullOr"].includes(method))
        return nested(required(Arr.head(value.arguments)));
      if (method === "Literal" || method === "Literals") {
        const expression = required(Arr.head(value.arguments));
        const options = ts.isArrayLiteralExpression(expression) ? expression.elements : [expression];
        if (options.length > 0 && options.length <= 128) return { _tag: "Choice", options: options.map((option) => string(option, source)) };
      }
    }
    if (ts.isIdentifier(callee) && callee.text === "emptyUntilSet") return nested(required(Arr.head(value.arguments)));
  }
  return { _tag: "Json" };
}

/** The generated definition points to the task schema, either in its settings file or in a sibling module. */
function taskInputs(task: ts.Expression, settings: ts.SourceFile, sourceAt: (path: string) => ts.SourceFile): CompletionField[] {
  const { expression: make, source } = declaration(task, settings, sourceAt);
  if (!ts.isCallExpression(make) || !ts.isPropertyAccessExpression(make.expression) || !["make", "makeWithFiles"].includes(make.expression.name.text)) {
    return invalid();
  }
  const budget = { remaining: 2000 };
  const config = properties(required(Arr.head(make.arguments)), source, budget);
  const fields = declaration(required(Option.fromUndefinedOr(config.get("fields"))), source, sourceAt);
  const struct = fields.expression;
  if (!ts.isCallExpression(struct) || !ts.isPropertyAccessExpression(struct.expression) || struct.expression.name.text !== "Struct") return invalid();
  const schema = properties(required(Arr.head(struct.arguments)), fields.source, budget);
  if (schema.size > 256) return invalid();
  return publicInputs(
    [...schema].map(([name, expression]): CompletionField => {
      try {
        return { name, input: schemaInput(expression, fields.source) };
      } catch {
        // A custom codec can still be supplied as JSON. It cannot safely offer a guessed set of values.
        return { name, input: { _tag: "Json" } };
      }
    }),
  );
}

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
    const spreads = config.properties
      .filter(ts.isSpreadAssignment)
      .filter(
        ({ expression }) =>
          !(
            ts.isPropertyAccessExpression(expression) &&
            ts.isIdentifier(expression.expression) &&
            expression.expression.text === "Workflow" &&
            expression.name.text === "WORKFLOW_DEFAULTS"
          ),
      );
    const { expression: spread } = required(Arr.head(spreads));
    if (spreads.length !== 1 || !ts.isIdentifier(spread)) return invalid();
    const isUnsupported = (field: ts.PropertyName) => !ts.isIdentifier(field) || field.text === "resources";
    if (config.properties.some((property) => Option.exists(Option.fromUndefinedOr(property.name), isUnsupported))) return invalid();
    const settings = importOf(definition, spread.text);
    if (!settings.file.startsWith("../")) return invalid();
    const path = posix.join(GENERATED, settings.file + ".ts");
    if (!path.startsWith("package/src/")) return invalid();
    const source = sourceAt(path);
    const settingsFields = properties(variable(source, settings.name), source, budget);
    const maybeInputs = Option.flatMap(Option.fromUndefinedOr(settingsFields.get("task")), (task) => Option.liftThrowable(taskInputs)(task, source, sourceAt));
    // An empty list marks a parsed version with no static fields. An absent list still needs migration.
    const inputs = Option.getOrElse(maybeInputs, () => []);
    const maybeDeclaration = Option.fromUndefinedOr(settingsFields.get("resources"));
    if (Option.isNone(maybeDeclaration)) return { name, resources: [], inputs };
    const model = declaration(maybeDeclaration.value, source, sourceAt);
    const resources = properties(model.expression, model.source, budget);
    remainingResources -= resources.size;
    if (remainingResources < 0) return invalid();
    return {
      name,
      inputs,
      resources: [...resources].map(([name, expression]) => {
        if (name.length === 0 || name.length > 256) return invalid();
        const fields = properties(expression, model.source, budget);
        const fieldNamed = (field: string) => string(required(Option.fromUndefinedOr(fields.get(field))), model.source);
        return { name, provider: fieldNamed("provider"), type: fieldNamed("type") };
      }),
    };
  });
}

/** Read only literal choices, including the literal Map whose keys the organization abstraction returns for hosting. */
function literalOptions(input: ts.Expression, source: ts.SourceFile): string[] {
  if (!ts.isCallExpression(input) || !ts.isPropertyAccessExpression(input.expression) || input.expression.name.text !== "Choice") return invalid();
  const config = required(Arr.head(input.arguments));
  if (!ts.isObjectLiteralExpression(config)) return invalid();
  const options = required(Arr.findFirst(config.properties, (field) => Option.contains(writtenName(field), "options")));
  if (!ts.isMethodDeclaration(options)) return invalid();
  const body = required(Option.fromUndefinedOr(options.body));
  const first = required(Arr.head(body.statements));
  if (body.statements.length !== 1 || !ts.isReturnStatement(first)) return invalid();
  let values = unwrapped(required(Option.fromUndefinedOr(first.expression)));
  if (ts.isIdentifier(values)) values = variable(source, values.text);
  if (!ts.isArrayLiteralExpression(values) || values.elements.length > 128) return invalid();
  const head = required(Arr.head(values.elements));
  if (values.elements.length === 1 && ts.isSpreadElement(head)) {
    const keys = head.expression;
    if (!ts.isCallExpression(keys) || !ts.isPropertyAccessExpression(keys.expression) || keys.expression.name.text !== "keys") return invalid();
    const mapName = keys.expression.expression;
    if (!ts.isIdentifier(mapName)) return invalid();
    const map = variable(source, mapName.text);
    if (!ts.isNewExpression(map) || !ts.isIdentifier(map.expression) || map.expression.text !== "Map") return invalid();
    const pairs = required(Arr.head(required(Option.fromUndefinedOr(map.arguments))));
    if (!ts.isArrayLiteralExpression(pairs) || pairs.elements.length > 128) return invalid();
    return pairs.elements.map((pair) => (ts.isArrayLiteralExpression(pair) ? string(required(Arr.head(pair.elements)), source) : invalid()));
  }
  return values.elements.map((entry) => string(entry, source));
}

function createFields(source: ts.SourceFile) {
  const budget = { remaining: 2000 };
  const create = properties(variable(source, "abstractCreate"), source, budget);
  return properties(required(Option.fromUndefinedOr(create.get("inputs"))), source, budget);
}

/** The same order as createInputs: unique template fields followed by additional declared fields. No create code runs. */
export function publishedCreateInputs(files: ReadonlyMap<string, Uint8Array>, replacements: Readonly<Record<string, string>>): CompletionField[] {
  const fields = new Map<string, CompletionField["input"]>();
  for (const name of Object.values(replacements)) fields.set(name, { _tag: "FreeText" });
  for (const [path, bytes] of files) {
    if (!path.startsWith("package/src/") || !path.endsWith(".ts") || bytes.length > 256_000) continue;
    const text = new TextDecoder().decode(bytes);
    if (!/export\s+const\s+abstractCreate\b/.test(text)) continue;
    const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, false, ts.ScriptKind.TS);
    if (hasSyntaxErrors(source)) continue;
    const maybeDeclared = Option.liftThrowable(createFields)(source);
    if (Option.isNone(maybeDeclared)) continue;
    for (const [name, value] of maybeDeclared.value) {
      const maybeChoices = Option.liftThrowable(literalOptions)(value, source);
      fields.set(name, Option.isSome(maybeChoices) ? { _tag: "Choice", options: maybeChoices.value } : { _tag: "FreeText" });
    }
    break;
  }
  return [...fields].map(([name, input]) => ({ name, input }));
}
