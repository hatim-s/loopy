import { isBoolean, isNumber, isString } from "@loopy/core";
import type { Expression, Statement } from "oxc-parser";
import { type Binding, type Context, name, refuse, type Scope, unwrap } from "./ast";
import { callRule, propertyRule, type RuleVisitors } from "./call-rules";

export function inspectConstants(
  context: Context,
  declarations: Extract<Statement, { type: "VariableDeclaration" }>["declarations"],
  scope: Scope,
  bindingFor: (init: Expression) => Binding,
  message: string,
) {
  for (const declaration of declarations) {
    if (
      declaration.id.type !== "Identifier" ||
      !declaration.init ||
      scope.has(declaration.id.name)
    ) {
      refuse(context, declaration, "invalid_binding", message);
      continue;
    }

    expressionRule(context, declaration.init, scope);
    scope.set(declaration.id.name, bindingFor(declaration.init));
  }
}

function callback(context: Context, node: Expression, scope: Scope) {
  if (node.type !== "ArrowFunctionExpression" || node.async) {
    refuse(
      context,
      node,
      "synchronous_run",
      "Use a synchronous arrow function for graph construction.",
    );

    return;
  }

  const local = new Map(scope);

  for (const parameter of node.params) {
    if (parameter.type === "Identifier") {
      local.set(parameter.name, "ref");
    } else if (parameter.type === "ObjectPattern") {
      for (const property of parameter.properties) {
        if (
          property.type === "Property" &&
          !property.computed &&
          name(property.key) !== null &&
          property.value.type === "Identifier"
        ) {
          local.set(property.value.name, "ref");
        } else {
          refuse(context, property, "invalid_binding", "Use simple reference bindings.");
        }
      }
    } else {
      refuse(context, parameter, "invalid_binding", "Use simple reference bindings.");
    }
  }

  if (node.body.type === "BlockStatement") {
    for (const statement of node.body.body) {
      statementRule(context, statement, local);
    }
  } else {
    expressionRule(context, node.body, local);
  }
}

const visitors: RuleVisitors = { expression: expressionRule, callback };

export function expressionRule(context: Context, raw: Expression, scope: Scope): void {
  const node = unwrap(raw);

  switch (node.type) {
    case "Literal":
      if (
        node.value !== null &&
        !isString(node.value) &&
        !isNumber(node.value) &&
        !isBoolean(node.value)
      ) {
        refuse(context, node, "forbidden_expression", "Use JSON literals in graph construction.");
      }

      return;
    case "Identifier":
      if (
        !["value", "ref", "graph"].includes(scope.get(node.name) ?? "") &&
        node.name !== "undefined"
      ) {
        refuse(
          context,
          node,
          "invalid_reference",
          "Use a literal or an immutable graph reference.",
        );
      }

      return;
    case "CallExpression":
      callRule(context, node, scope, visitors);

      return;
    case "ObjectExpression":
      propertyRule(context, node, scope, undefined, visitors);

      return;
    case "ArrayExpression":
      for (const item of node.elements) {
        if (item === null || item.type === "SpreadElement") {
          refuse(context, node, "forbidden_expression", "Use explicit array items.");
        } else {
          expressionRule(context, item, scope);
        }
      }

      return;
    case "UnaryExpression":
      if (
        node.operator === "-" &&
        node.argument.type === "Literal" &&
        isNumber(node.argument.value)
      ) {
        return;
      }

      break;
    case "AwaitExpression":
      refuse(context, node, "await_forbidden", "Graph construction cannot await.");

      return;
    case "TemplateLiteral":
      if (node.expressions.length === 0) {
        return;
      }

      refuse(context, node, "template_reference", "Use format() to interpolate graph references.");

      return;
  }

  refuse(
    context,
    node,
    "forbidden_expression",
    "Graph construction accepts only SDK calls, references and literals.",
  );
}

function statementRule(context: Context, statement: Statement, scope: Scope) {
  if (statement.type === "VariableDeclaration" && statement.kind === "const") {
    inspectConstants(
      context,
      statement.declarations,
      scope,
      () => "ref",
      "Use unique const bindings for graph values.",
    );
  } else if (statement.type === "ReturnStatement") {
    if (statement.argument) {
      expressionRule(context, statement.argument, scope);
    }
  } else if (statement.type === "ExpressionStatement") {
    expressionRule(context, statement.expression, scope);
  } else {
    refuse(
      context,
      statement,
      "forbidden_statement",
      "Graph construction allows const declarations, SDK calls and return only.",
    );
  }
}
