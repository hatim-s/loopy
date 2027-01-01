import { sourceBindings } from "../shared/scope.mjs";
import { resolvedTypeMatches } from "../shared/type-alias-resolution.mjs";
export const noUnknownTypeAliasesRule = {
  meta: {
    type: "problem",
    docs: {
      description: "Disallow type aliases whose resolved type is unknown; unknown must remain visible at an allowed boundary."
    },
    messages: {
      unknownAlias: "Type alias `{{alias}}` hides `unknown`. Keep `unknown` explicit at the parsing boundary or on an allowed `cause` field; otherwise use the parsed owner type."
    }
  },
  create(context) {
    const environment = sourceBindings(context.sourceCode);
    return {
      TSTypeAliasDeclaration(node) {
        if (!resolvedTypeMatches(node.typeAnnotation, environment, "TSUnknownKeyword")) {
          return;
        }
        context.report({
          node: node.id,
          messageId: "unknownAlias",
          data: { alias: node.id.name }
        });
      }
    };
  }
};
