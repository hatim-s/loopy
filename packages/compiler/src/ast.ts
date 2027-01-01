import { isString } from "@loopy/core";
import { COMMAND_CALL, sdkCalls } from "@loopy/sdk/graph-host";
import type { Expression, Node } from "oxc-parser";
import type { moduleDiagnostics } from "./diagnostic";
import type { CompilerDiagnosticCode, SourceCall } from "./types";

type Binding = "sdk" | "subgraph" | "command" | "value" | "ref" | "function" | "graph";

export type Scope = Map<string, Binding>;

export type Context = {
  file: string;
  source: string;
  scope: Scope;
  refuse: ReturnType<typeof moduleDiagnostics>;
  modules: { start: number; end: number; path: string }[];
  sourceCalls: SourceCall[];
};

export function name(node: Node): string | null {
  if (node.type === "Identifier") {
    return node.name;
  }

  if (node.type === "Literal" && isString(node.value)) {
    return node.value;
  }

  return null;
}

const FORBIDDEN_MEMBERS = new Set([
  "constructor",
  "prototype",
  "__proto__",
  "call",
  "apply",
  "bind",
]);

/** Resolve the root binding and the SDK member in the same walk. */
export function callSyntax(callee: Expression, scope: Scope) {
  let root = callee;
  let suffix = "";

  while (root.type === "MemberExpression") {
    const { property } = root;

    if (root.computed || property.type !== "Identifier" || FORBIDDEN_MEMBERS.has(property.name)) {
      return null;
    }

    suffix = `.${property.name}${suffix}`;
    root = root.object;
  }

  if (root.type !== "Identifier") {
    return null;
  }

  const binding = scope.get(root.name);

  if (binding !== "sdk" && binding !== "command" && binding !== "subgraph") {
    return null;
  }

  const call = root.name + suffix;

  const syntax =
    binding === "sdk" ? sdkCalls.get(call) : binding === "command" ? COMMAND_CALL : undefined;

  return { call, syntax, known: binding !== "sdk" || syntax !== undefined };
}

export function literal(
  context: Context,
  node: Node | undefined,
  code: CompilerDiagnosticCode = "literal_required",
) {
  if (!node || node.type !== "Literal" || !isString(node.value)) {
    context.refuse(
      node ?? { start: 0 },
      code,
      "Use a string literal here, not a variable, template or expression.",
    );

    return null;
  }

  return node.value;
}

export function declarationKind(expression: Expression | null, scope: Scope): Binding {
  const node = expression && unwrap(expression);

  if (node?.type === "Identifier") {
    return scope.get(node.name) ?? "value";
  }

  return node?.type === "CallExpression"
    ? (callSyntax(node.callee, scope)?.syntax?.binding ?? "ref")
    : "value";
}

export function unwrap(node: Expression): Expression;
export function unwrap(node: Node): Node;
export function unwrap(node: Node): Node {
  switch (node.type) {
    case "TSAsExpression":
    case "TSSatisfiesExpression":
    case "TSNonNullExpression":
      return unwrap(node.expression);
    default:
      return node;
  }
}
