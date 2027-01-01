import { sourceBindings } from "../shared/scope.mjs";
import { hasDocumentedBoundary, documentedBoundarySchema } from "../shared/documented-boundary.mjs";
import {
  classifyUnsafeDictionary,
  classifyUnsafeDictionaryValue
} from "../shared/dictionary-types.mjs";
import { visibleTypeAlias } from "../shared/type-alias-resolution.mjs";
function isInsideTypeAliasDeclaration(node) {
  let current = node.parent;
  while (current !== null && current.type !== "Program") {
    if (current.type === "TSTypeAliasDeclaration")
      return true;
    current = current.parent;
  }
  return false;
}
function isPlainAliasConsumerUse(node, environment) {
  if (node.type !== "TSTypeReference" || node.typeArguments?.params.length)
    return false;
  return visibleTypeAlias(node, environment) !== null && !isInsideTypeAliasDeclaration(node);
}
function isInsideTypeParameterConstraint(node) {
  let child = node;
  let parent = child.parent;
  while (parent !== null && parent.type !== "Program") {
    if (parent.type === "TSTypeParameter" && parent.constraint === child)
      return true;
    child = parent;
    parent = child.parent;
  }
  return false;
}
function unsafeDictionary(node, environment) {
  if (isInsideTypeParameterConstraint(node) || isPlainAliasConsumerUse(node, environment)) {
    return null;
  }
  const unsafe = classifyUnsafeDictionary(node, environment);
  if (unsafe === null) {
    return null;
  }

  // Report a wrapped dictionary once, at the outermost matching type.
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (classifyUnsafeDictionary(parent, environment) !== null) {
      return null;
    }
  }
  return unsafe;
}
export const noUnsafeDictionaryTypeRule = {
  meta: {
    type: "problem",
    schema: documentedBoundarySchema,
    docs: {
      description: "Disallow object-dictionary contracts whose direct value type is unknown, any, object, {}, or a union/alias containing one of those escape hatches."
    },
    messages: {
      unsafeDictionary: "This dictionary's {{value}} value type gives callers no concrete value contract. Use an owner/schema-derived value type; parse external payloads before insertion."
    }
  },
  create(context) {
    const environment = sourceBindings(context.sourceCode);
    const report = (node, value) => {
      if (value === null || value === "unknown" && hasDocumentedBoundary(context, node)) {
        return;
      }
      context.report({ node, messageId: "unsafeDictionary", data: { value } });
    };
    const reportIfUnsafe = (node) => report(node, unsafeDictionary(node, environment));
    return {
      TSTypeReference: reportIfUnsafe,
      TSTypeLiteral: reportIfUnsafe,
      TSMappedType: reportIfUnsafe,
      TSIndexSignature(node) {
        if (node.typeAnnotation && node.parent.type !== "TSTypeLiteral") {
          report(node, classifyUnsafeDictionaryValue(node.typeAnnotation.typeAnnotation, environment));
        }
      }
    };
  }
};
