import { resolveVariable, staticMemberName } from "./scope.mjs";

export function reflectRule(method, { description, messageId, message }) {
  return {
    meta: { type: "problem", docs: { description }, messages: { [messageId]: message } },
    create(context) {
      return {
        CallExpression(node) {
          const { callee } = node;
          if (staticMemberName(callee) !== method) {
            return;
          }
          const owner = callee.object;
          if (owner.type === "Identifier" && owner.name === "Reflect" &&
            !resolveVariable(context.sourceCode, owner)?.defs.length) {
            context.report({ node, messageId });
          }
        }
      };
    }
  };
}
