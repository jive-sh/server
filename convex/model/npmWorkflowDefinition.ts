"use node";

import { posix } from "node:path";
import ts from "typescript";
import type { PublishedWorkflowMetadata } from "./workflowCatalog";

type Workflows = Extract<PublishedWorkflowMetadata, { status: "ready" }>["workflows"];
const GENERATED = "package/src/generated";
const invalid = (): never => { throw new Error("unsupported published workflow definition"); };

function unwrapped(expression: ts.Expression): ts.Expression {
  while (ts.isParenthesizedExpression(expression) || ts.isAsExpression(expression) || ts.isSatisfiesExpression(expression) || ts.isTypeAssertionExpression(expression)) {
    expression = expression.expression;
  }
  return expression;
}

function variable(source: ts.SourceFile, name: string): ts.Expression {
  for (const statement of source.statements) {
    if (!ts.isVariableStatement(statement) || !(statement.declarationList.flags & ts.NodeFlags.Const)) continue;
    for (const { name: declared, initializer } of statement.declarationList.declarations) {
      if (ts.isIdentifier(declared) && declared.text === name && initializer) return unwrapped(initializer);
    }
  }
  return invalid();
}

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
    } else if (!property.name || !(ts.isIdentifier(property.name) || ts.isStringLiteral(property.name))) {
      return invalid();
    } else if (ts.isPropertyAssignment(property)) {
      fields.set(property.name.text, property.initializer);
    } else if (property.name.text === "resources" || property.name.text === "provider" || property.name.text === "type") {
      return invalid();
    }
  }
  return fields;
}

function string(expression: ts.Expression | undefined, source: ts.SourceFile): string {
  if (!expression) return invalid();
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
    const bindings = statement.importClause?.namedBindings;
    if (!bindings || !ts.isNamedImports(bindings)) continue;
    for (const named of bindings.elements) {
      if (named.name.text === local) return { file: statement.moduleSpecifier.text, name: named.propertyName?.text ?? named.name.text };
    }
  }
  return invalid();
}

/** Reads the compiler's generated export list, generated Workflow.make call and its settings import as source data. */
export function publishedWorkflows(files: ReadonlyMap<string, Uint8Array>): Workflows {
  const parsed = new Map<string, ts.SourceFile>();
  const sourceAt = (path: string) => {
    const known = parsed.get(path);
    if (known) return known;
    const content = files.get(path);
    if (!content || content.length > 256_000) return invalid();
    const source = ts.createSourceFile(path, new TextDecoder("utf-8", { fatal: true }).decode(content), ts.ScriptTarget.Latest, false, ts.ScriptKind.TS);
    const diagnostics = (source as ts.SourceFile & { parseDiagnostics?: readonly ts.Diagnostic[] }).parseDiagnostics;
    if (diagnostics?.length) return invalid();
    parsed.set(path, source);
    return source;
  };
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
    if (!ts.isCallExpression(make) || !ts.isPropertyAccessExpression(make.expression) || !ts.isIdentifier(make.expression.expression) ||
        make.expression.expression.text !== "Workflow" || make.expression.name.text !== "make" || make.arguments.length !== 1) return invalid();
    const config = make.arguments[0];
    if (!ts.isObjectLiteralExpression(config)) return invalid();
    const nameField = config.properties.find((field): field is ts.PropertyAssignment =>
      ts.isPropertyAssignment(field) && ts.isIdentifier(field.name) && field.name.text === "name");
    const name = string(nameField?.initializer, definition);
    if (name !== exported.name || names.has(name)) return invalid();
    names.add(name);
    const spreads = config.properties.filter(ts.isSpreadAssignment);
    if (spreads.length !== 1 || !ts.isIdentifier(spreads[0].expression)) return invalid();
    if (config.properties.some((field) => field.name && (!ts.isIdentifier(field.name) || field.name.text === "resources"))) return invalid();
    const settings = importOf(definition, spreads[0].expression.text);
    if (!settings.file.startsWith("../")) return invalid();
    const path = posix.join(GENERATED, settings.file + ".ts");
    if (!path.startsWith("package/src/")) return invalid();
    const source = sourceAt(path);
    const declaration = properties(variable(source, settings.name), source, budget).get("resources");
    if (declaration === undefined) return { name, resources: [] };
    const resources = properties(declaration, source, budget);
    remainingResources -= resources.size;
    if (remainingResources < 0) return invalid();
    return {
      name, resources: [...resources].map(([name, expression]) => {
        if (name.length === 0 || name.length > 256) return invalid();
        const fields = properties(expression, source, budget);
        return { name, provider: string(fields.get("provider"), source), type: string(fields.get("type"), source) };
      }),
    };
  });
}
