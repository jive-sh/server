import { expect, test } from "bun:test";
import { componentsGeneric, getFunctionAddress } from "convex/server";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { installedConnectors } from "../convex/model/installedConnectors";

test("the connector reader registry matches server mounts in both directions", () => {
  const file = ts.createSourceFile("convex.config.ts", readFileSync(new URL("../convex/convex.config.ts", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true);
  const connectorDefinitions = new Set<string>();
  for (const statement of file.statements) {
    if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier)
        && /^jive-(?:resource-)?connector-.*\/convex\.config\.js$/.test(statement.moduleSpecifier.text)
        && statement.importClause?.name !== undefined) {
      connectorDefinitions.add(statement.importClause.name.text);
    }
  }
  const mounted: string[] = [];
  for (const statement of file.statements) {
    if (!ts.isExpressionStatement(statement) || !ts.isCallExpression(statement.expression)) continue;
    const { expression, arguments: [definition, options] } = statement.expression;
    if (!ts.isPropertyAccessExpression(expression) || expression.expression.getText(file) !== "app"
        || expression.name.text !== "use" || definition === undefined || !ts.isIdentifier(definition)
        || !connectorDefinitions.has(definition.text)) continue;
    const name = options && ts.isObjectLiteralExpression(options)
      ? options.properties.find((property) => ts.isPropertyAssignment(property) && property.name.getText(file) === "name")
      : undefined;
    if (name === undefined || !ts.isPropertyAssignment(name) || !ts.isStringLiteral(name.initializer)) {
      throw new Error("Connector mounts must declare the name used by the read registry.");
    }
    mounted.push(name.initializer.text);
  }
  const components = componentsGeneric();
  const expected = mounted.map((name) => getFunctionAddress(components[name]!.connection!.types).reference).sort();
  const registered = Object.values(installedConnectors).map(({ connection }) => getFunctionAddress(connection.types).reference).sort();
  expect(registered).toEqual(expected);
});
