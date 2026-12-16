import type { Statement } from "oxc-parser";
import { type Context, declarationKind, refuse } from "./ast";
import { expressionRule, inspectConstants } from "./rules";

export const DEFAULT_LOOPY = "Default-export a loopy() builder result.";

export function declarations(statement: Statement) {
  return statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
}

function defaultExport(
  context: Context,
  statement: Extract<Statement, { type: "ExportDefaultDeclaration" }>,
  requireLoopy: boolean,
) {
  const expression = statement.declaration;

  const declared =
    expression.type === "FunctionDeclaration" ||
    expression.type === "ClassDeclaration" ||
    expression.type === "TSInterfaceDeclaration";

  if (declared || (requireLoopy && declarationKind(expression, context.scope) !== "graph")) {
    refuse(context, statement, "default_loopy", DEFAULT_LOOPY);
  }

  if (!declared) {
    expressionRule(context, expression, context.scope);
  }
}

export function inspectStatements(
  context: Context,
  statements: Statement[],
  requireLoopy: boolean,
) {
  for (const statement of statements) {
    const node = declarations(statement);

    if (
      statement.type === "ExportAllDeclaration" ||
      (statement.type === "ExportNamedDeclaration" && statement.source)
    ) {
      refuse(
        context,
        statement,
        "module_import",
        "Import and export author bindings explicitly without re-exports. Import the binding, then export it by name.",
      );
      continue;
    }

    if (
      !node ||
      statement.type === "ImportDeclaration" ||
      [
        "TSTypeAliasDeclaration",
        "TSInterfaceDeclaration",
        "TSDeclareFunction",
        "FunctionDeclaration",
      ].includes(node.type)
    ) {
      continue;
    }

    if (node.type === "VariableDeclaration" && node.kind === "const") {
      inspectConstants(
        context,
        node.declarations,
        context.scope,
        (init) => declarationKind(init, context.scope),
        "Use unique const declarations with a plain name and an initial value.",
      );
    } else if (statement.type === "ExportDefaultDeclaration") {
      defaultExport(context, statement, requireLoopy);
    } else {
      refuse(
        context,
        statement,
        "module_effect",
        "Builder modules allow imports, const data, descriptors and subgraphs only. Use const for module values and move other logic into a code() step.",
      );
    }
  }
}
