import { dirname, resolve } from "node:path";
import { isReservedGraphName, isString } from "@loopy/core";
import type { CallSyntax } from "@loopy/sdk/graph-host";
import type { Expression } from "oxc-parser";
import {
  type Context,
  callable,
  callSyntax,
  literal,
  name,
  type Property,
  refuse,
  type Scope,
  unwrap,
} from "./ast";

export type RuleVisitors = {
  expression: (context: Context, node: Expression, scope: Scope) => void;
  callback: (context: Context, node: Expression, scope: Scope) => void;
};

function moduleProperty(context: Context, property: Property) {
  const path = literal(context, property.value, "module_path");

  if (path === null) {
    return;
  }

  if (!path.startsWith("./") && !path.startsWith("../")) {
    refuse(context, property, "module_path", "Code and parser modules must use a relative path.");

    return;
  }

  context.modules.push({
    start: property.value.start,
    end: property.value.end,
    path: resolve(dirname(context.file), path),
  });
}

function optionRole(syntax: CallSyntax | undefined, key: string) {
  return syntax?.keys && Object.hasOwn(syntax.keys, key) ? syntax.keys[key] : undefined;
}

function propertyValue(
  context: Context,
  property: Property,
  scope: Scope,
  syntax: CallSyntax | undefined,
  visitors: RuleVisitors,
) {
  const key = name(property.key);

  if (key !== null && isReservedGraphName(key)) {
    refuse(context, property, "reserved_name", "This property name is reserved by the graph.");

    return;
  }

  if (key === null) {
    refuse(context, property, "literal_key", "Object keys must be strings.");

    return;
  }

  const role = optionRole(syntax, key);

  if (role === "literal") {
    literal(context, property.value);

    return;
  }

  if (role === "module") {
    moduleProperty(context, property);

    return;
  }

  if (role === "callback" || syntax?.callbacks === "options") {
    visitors.callback(context, property.value, scope);

    return;
  }

  if (property.value.type === "ArrowFunctionExpression") {
    refuse(context, property, "invalid_callback", "Callbacks belong to control nodes and run.");

    return;
  }

  if (property.value.type === "ObjectExpression") {
    propertyRule(context, property.value, scope, undefined, visitors);
  } else {
    visitors.expression(context, property.value, scope);
  }
}

export function propertyRule(
  context: Context,
  expression: Extract<Expression, { type: "ObjectExpression" }>,
  scope: Scope,
  syntax: CallSyntax | undefined,
  visitors: RuleVisitors,
) {
  for (const property of expression.properties) {
    if (property.type !== "Property" || property.computed || property.method) {
      refuse(context, property, "literal_key", "Object keys must be literal property names.");
      continue;
    }

    propertyValue(context, property, scope, syntax, visitors);
  }
}

function callArguments(
  context: Context,
  node: Extract<Expression, { type: "CallExpression" }>,
  scope: Scope,
  syntax: CallSyntax | undefined,
  visitors: RuleVisitors,
) {
  for (const [index, original] of node.arguments.entries()) {
    const argument = original.type === "SpreadElement" ? original : unwrap(original);
    const options = syntax?.options === "all" || syntax?.options === index;

    if (options && argument.type !== "ObjectExpression") {
      refuse(
        context,
        argument,
        "options_not_literal",
        "Use an inline object literal for SDK options.",
      );
      continue;
    }

    if (argument.type === "SpreadElement") {
      refuse(
        context,
        argument,
        "forbidden_expression",
        "Spread arguments are unavailable in graph builders.",
      );
    } else if (argument.type === "ArrowFunctionExpression" && syntax?.callbacks === "arguments") {
      visitors.callback(context, argument, scope);
    } else if (argument.type === "ObjectExpression") {
      propertyRule(context, argument, scope, options ? syntax : undefined, visitors);
    } else {
      visitors.expression(context, argument, scope);
    }
  }
}

export function callRule(
  context: Context,
  node: Extract<Expression, { type: "CallExpression" }>,
  scope: Scope,
  visitors: RuleVisitors,
) {
  const call = callable(node.callee, scope);

  const get =
    node.callee.type === "MemberExpression" &&
    !node.callee.computed &&
    name(node.callee.property) === "get";

  if (get && node.callee.type === "MemberExpression") {
    visitors.expression(context, node.callee.object, scope);
    literal(context, node.arguments[0]);

    if (node.arguments.length !== 1) {
      refuse(context, node, "literal_required", "ref.get takes one literal key.");
    }

    return;
  }

  if (call === null || node.optional) {
    refuse(context, node, "forbidden_call", "Call an SDK export or a declared subgraph only.");

    return;
  }

  const { known, syntax } = callSyntax(call, scope);

  if (!known) {
    refuse(context, node, "unknown_sdk_call", "Call an exported SDK function or namespace member.");

    return;
  }

  const label = node.arguments[0];

  if (syntax?.source && label?.type === "Literal" && isString(label.value)) {
    context.sourceCalls.push({
      kind: syntax.source,
      label: label.value,
      start: node.start,
      end: node.end,
    });
  }

  if (syntax?.label) {
    literal(context, label);
  }

  callArguments(context, node, scope, syntax, visitors);
}
