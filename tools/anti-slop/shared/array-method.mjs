import { constDeclarator, isReassigned, resolveVariable, staticMemberName } from "./scope.mjs";
export function unwrapArrayExpression(node) {
  while (node.type === "ParenthesizedExpression" || node.type === "ChainExpression" || node.type === "TSAsExpression" || node.type === "TSTypeAssertion" || node.type === "TSNonNullExpression" || node.type === "TSSatisfiesExpression") {
    node = node.expression;
  }
  return node;
}
export function resolveArrayBinding(sourceCode, node) {
  node = unwrapArrayExpression(node);
  return node.type === "Identifier" ? resolveVariable(sourceCode, node) : null;
}
export function arrayMethodTarget(node) {
  node = unwrapArrayExpression(node);
  const name = staticMemberName(node);
  return name === null ? null : { name, object: node.object };
}
function isArrayAnnotation(type) {
  if (type.type === "TSArrayType" || type.type === "TSTupleType")
    return true;
  if (type.type === "TSParenthesizedType")
    return isArrayAnnotation(type.typeAnnotation);
  if (type.type === "TSTypeOperator" && type.operator === "readonly") {
    return isArrayAnnotation(type.typeAnnotation);
  }
  return type.type === "TSTypeReference" && type.typeName.type === "Identifier" && (type.typeName.name === "Array" || type.typeName.name === "ReadonlyArray");
}
export function isKnownArrayExpression(sourceCode, node, visited = new Set) {
  node = unwrapArrayExpression(node);
  if (node.type === "ArrayExpression")
    return true;
  if (node.type === "CallExpression") {
    const method = arrayMethodTarget(node.callee);
    return method !== null && ["map", "filter", "flatMap", "slice", "concat", "toSorted", "toReversed", "toSpliced"].includes(method.name) && isKnownArrayExpression(sourceCode, method.object, visited);
  }
  if (node.type !== "Identifier")
    return false;
  const variable = resolveArrayBinding(sourceCode, node);
  if (variable === null || visited.has(variable))
    return false;
  visited.add(variable);
  for (const identifier of variable.identifiers) {
    const annotation = identifier.typeAnnotation?.typeAnnotation;
    if (annotation) {
      return !isReassigned(variable) && isArrayAnnotation(annotation);
    }
  }
  const declarator = constDeclarator(variable);
  return declarator?.id.type === "Identifier" && isKnownArrayExpression(sourceCode, declarator.init, visited);
}
