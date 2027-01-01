import { sourceBindings } from "../shared/scope.mjs";
import { functionVisitors } from "../shared/function-parameters.mjs";
import { resolvedTypeMatches } from "../shared/type-alias-resolution.mjs";
export const noUnknownReturnsRule = {
  meta: {
    type: "problem",
    docs: {
      description: "Disallow functions whose explicit return contract is unknown or Promise<unknown>."
    },
    messages: {
      unknownReturn: "This function exposes `unknown` to its caller. Parse the value at its boundary and return a named domain type."
    }
  },
  create(context) {
    const environment = sourceBindings(context.sourceCode);
    const checkReturnType = (node) => {
      const returnType = node.returnType?.typeAnnotation;
      if (!returnType) {
        return;
      }
      // Generic constraints bound inference without exposing unknown as the function result.
      for (let parent = node.parent; parent; parent = parent.parent) {
        if (parent.type === "TSTypeParameter") {
          return;
        }
        if (parent.type === "FunctionDeclaration" || parent.type === "TSDeclareFunction") {
          break;
        }
      }
      if (resolvedTypeMatches(returnType, environment, "TSUnknownKeyword", ["Promise", "PromiseLike"])) {
        context.report({ node: returnType, messageId: "unknownReturn" });
      }
    };
    return functionVisitors(checkReturnType);
  }
};
