const DEFAULT_SAFETY_MARKERS = ["SAFETY"];
const commentOwnerKinds = new Set([
  "ExpressionStatement",
  "PropertyDefinition",
  "ReturnStatement",
  "ThrowStatement",
  "VariableDeclaration"
]);
function isConstAssertion(node) {
  return node.typeAnnotation.type === "TSTypeReference" && node.typeAnnotation.typeName.type === "Identifier" && node.typeAnnotation.typeName.name === "const";
}
function configuredSafetyMarkers(option) {
  const configured = option?.markers?.map((marker) => marker.trim()).filter(Boolean);
  const markers = configured?.length ? configured : DEFAULT_SAFETY_MARKERS;
  return { first: markers[0], pattern: markerPattern(markers) };
}
function markerPattern(markers) {
  const alternation = markers.map((marker) => marker.replaceAll(/[.*+?^${}()|[\]\\]/gu, String.raw`\$&`)).join("|");
  return new RegExp(String.raw`(?:^|[^\p{L}\p{N}_])(?:${alternation})\s*:\s*\S`, "u");
}
function hasSafetyJustificationBefore(sourceCode, owner, assertion, pattern) {
  return sourceCode.getCommentsBefore(owner).some((comment) => comment.range[1] <= assertion.range[0] && pattern.test(comment.value));
}
function hasSafetyComment(sourceCode, node, pattern) {
  let current = node;
  while (true) {
    if (hasSafetyJustificationBefore(sourceCode, current, node, pattern))
      return true;
    if (commentOwnerKinds.has(current.type)) {
      const exportDeclaration = current.parent;
      return exportDeclaration.type === "ExportNamedDeclaration" && exportDeclaration.declaration === current && hasSafetyJustificationBefore(sourceCode, exportDeclaration, node, pattern);
    }
    if (current.parent.type === "Program")
      return false;
    current = current.parent;
  }
}
export const requireSafetyCommentForTypeAssertionRule = {
  meta: {
    type: "problem",
    docs: {
      description: "Require a nearby SAFETY comment for every TypeScript type assertion except const assertions."
    },
    messages: {
      missingSafetyComment: "This type assertion has no `{{marker}}:` justification. State the checked invariant immediately before the assertion or its containing statement."
    },
    schema: [
      {
        type: "object",
        properties: {
          markers: {
            type: "array",
            items: { type: "string", minLength: 1 },
            minItems: 1,
            uniqueItems: true
          }
        },
        additionalProperties: false
      }
    ],
    defaultOptions: [{ markers: DEFAULT_SAFETY_MARKERS }]
  },
  create(context) {
    let markers;
    const checkAssertion = (node) => {
      if (isConstAssertion(node)) {
        return;
      }
      markers ??= configuredSafetyMarkers(context.options[0]);
      if (hasSafetyComment(context.sourceCode, node, markers.pattern)) {
        return;
      }
      context.report({
        node,
        messageId: "missingSafetyComment",
        data: { marker: markers.first }
      });
    };
    return {
      TSAsExpression: checkAssertion,
      TSTypeAssertion: checkAssertion
    };
  }
};
