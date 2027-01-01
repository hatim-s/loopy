import type { ExportDefaultDeclaration, Statement } from "oxc-parser";
import { type Context, declarationKind } from "./ast";
import { expressionRule, inspectConstants } from "./rules";

const DEFAULT_LOOPY = "Default-export a loopy() builder result.";

function declarations(statement: Statement) {
  return statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
}

function defaultExport(
  context: Context,
  statement: ExportDefaultDeclaration,
  requireLoopy: boolean,
) {
  const expression = statement.declaration;

  const declared =
    expression.type === "FunctionDeclaration" ||
    expression.type === "ClassDeclaration" ||
    expression.type === "TSInterfaceDeclaration";

  if (declared || (requireLoopy && declarationKind(expression, context.scope) !== "graph")) {
    context.refuse(statement, "default_loopy", DEFAULT_LOOPY);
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

    if (node?.type === "FunctionDeclaration" && node.id) {
      context.scope.set(node.id.name, "function");
    }
  }

  let missingDefault = requireLoopy;

  for (const statement of statements) {
    const node = declarations(statement);

    if (
      statement.type === "ExportAllDeclaration" ||
      (statement.type === "ExportNamedDeclaration" && statement.source)
    ) {
      context.refuse(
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
      inspectConstants(context, node);
    } else if (statement.type === "ExportDefaultDeclaration") {
      missingDefault = false;
      defaultExport(context, statement, requireLoopy);
    } else {
      context.refuse(
        statement,
        "module_effect",
        "Builder modules allow imports, const data, descriptors and subgraphs only. Use const for module values and move other logic into a code() step.",
      );
    }
  }

  if (missingDefault) {
    context.refuse({ start: 0 }, "default_loopy", DEFAULT_LOOPY);
  }
}
