import { sourceBindings } from "../shared/scope.mjs";
import {
  functionParameterBindingName,
  functionParameterTypeAnnotation,
  functionVisitors
} from "../shared/function-parameters.mjs";
import { resolvedTypeMatches } from "../shared/type-alias-resolution.mjs";
export const noObjectParametersRule = {
  meta: {
    type: "problem",
    docs: {
      description: "Disallow object function parameters; inputs must use an owner-provided type and be parsed at their boundary."
    },
    messages: {
      objectParameter: "Parameter `{{parameter}}` uses the broad `object` type. Accept a named owner type; parse external input at its boundary before calling this function."
    }
  },
  create(context) {
    const environment = sourceBindings(context.sourceCode);
    const checkParameters = (node) => {
      for (const parameter of node.params) {
        const annotation = functionParameterTypeAnnotation(parameter);
        if (!annotation || !resolvedTypeMatches(annotation.typeAnnotation, environment, "TSObjectKeyword")) {
          continue;
        }
        context.report({
          node: annotation.typeAnnotation,
          messageId: "objectParameter",
          data: { parameter: functionParameterBindingName(parameter, context.sourceCode) }
        });
      }
    };
    return functionVisitors(checkParameters);
  }
};
