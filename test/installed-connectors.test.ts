import { expect, test } from "bun:test";
import { getFunctionAddress } from "convex/server";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { installedConnectors } from "../convex/model/installedConnectors";
import { Array as Arr, Option, pipe } from "effect";
import { componentFunction, fieldsOf } from "./support/calls";

const addressOf = (reference: Parameters<typeof getFunctionAddress>[0]) => fieldsOf(getFunctionAddress(reference))["reference"];

test("the connector reader registry matches server mounts in both directions", () => {
  const file = ts.createSourceFile(
    "convex.config.ts",
    readFileSync(new URL("../convex/convex.config.ts", import.meta.url), "utf8"),
    ts.ScriptTarget.Latest,
    true,
  );
  const connectorDefinitions = new Set<string>();
  for (const statement of file.statements) {
    if (
      ts.isImportDeclaration(statement) &&
      ts.isStringLiteral(statement.moduleSpecifier) &&
      /^jive-(?:resource-)?connector-.*\/convex\.config\.js$/.test(statement.moduleSpecifier.text)
    ) {
      for (const { text } of Option.toArray(Option.flatMapNullishOr(Option.fromUndefinedOr(statement.importClause), (clause) => clause.name)))
        connectorDefinitions.add(text);
    }
  }
  const mounted: string[] = [];
  for (const statement of file.statements) {
    if (!ts.isExpressionStatement(statement) || !ts.isCallExpression(statement.expression)) continue;
    const { expression, arguments: given } = statement.expression;
    if (!ts.isPropertyAccessExpression(expression) || expression.expression.getText(file) !== "app" || expression.name.text !== "use") continue;
    if (!Option.exists(Option.filter(Arr.get(given, 0), ts.isIdentifier), ({ text }) => connectorDefinitions.has(text))) continue;
    const maybeName = pipe(
      Option.filter(Arr.get(given, 1), ts.isObjectLiteralExpression),
      Option.flatMap(({ properties }) => Arr.findFirst(properties, (property) => ts.isPropertyAssignment(property) && property.name.getText(file) === "name")),
      Option.filter(ts.isPropertyAssignment),
      Option.map(({ initializer }) => initializer),
      Option.filter(ts.isStringLiteral),
    );
    mounted.push(Option.getOrThrowWith(maybeName, () => new Error("Connector mounts must declare the name used by the read registry.")).text);
  }
  const expected = mounted.map((name) => addressOf(componentFunction(name, "connection", "types"))).sort();
  const registered = Object.values(installedConnectors)
    .map(({ connection }) => addressOf(connection.types))
    .sort();
  expect(registered).toEqual(expected);
});
