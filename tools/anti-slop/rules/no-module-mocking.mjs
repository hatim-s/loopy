import { resolveVariable, staticMemberName } from "../shared/scope.mjs";

const moduleMockMethods = new Set(["module", "mock", "doMock", "unstable_mockModule"]);

function moduleMockCall(sourceCode, callee) {
  const method = staticMemberName(callee);
  if (!moduleMockMethods.has(method)) {
    return false;
  }
  const member = staticMemberName(callee.object);
  const owner = member === null ? callee.object : callee.object.object;
  if (owner.type !== "Identifier") {
    return false;
  }

  const variable = resolveVariable(sourceCode, owner);
  if (!variable?.defs.length) {
    return member === null && method !== "module" && (owner.name === "vi" || owner.name === "jest");
  }
  return variable.defs.some(({ type, node, parent }) => {
    if (type !== "ImportBinding" || parent?.type !== "ImportDeclaration") {
      return false;
    }
    const source = parent.source.value;
    let name;
    if (node.type === "ImportNamespaceSpecifier") {
      name = member;
    } else if (node.type === "ImportSpecifier" && member === null) {
      name = node.imported.name ?? node.imported.value;
    } else {
      return false;
    }
    if (source === "bun:test") {
      return method === "module" && name === "mock" ||
        method === "mock" && (name === "vi" || name === "jest");
    }
    return method !== "module" && (source === "vitest" && name === "vi" ||
      source === "@jest/globals" && name === "jest");
  });
}

export const noModuleMockingRule = {
  meta: {
    type: "problem",
    docs: { description: "Disallow module mocking in Bun, Vitest and Jest tests." },
    messages: {
      moduleMock: "Replace module mocking with dependency injection through a real interface, service layer, or faithful test implementation."
    }
  },
  create(context) {
    return {
      CallExpression(node) {
        if (moduleMockCall(context.sourceCode, node.callee)) {
          context.report({ node, messageId: "moduleMock" });
        }
      }
    };
  }
};
