import {
  classifyUnsafeDictionaryValue,
  classifyWideningTarget
} from "../shared/dictionary-types.mjs";
import {
  containsUnknownType,
  enclosingFunction,
  functionParameterBindingName,
  functionParameterTypeAnnotation,
  isFunctionDefinition
} from "../shared/function-parameters.mjs";
import { constDeclarator, resolveVariable, sourceBindings } from "../shared/scope.mjs";

function isAssertion(node) {
  return node.type === "TSAsExpression" || node.type === "TSTypeAssertion";
}

function unwrapExpression(expression, keepAssertions = false) {
  let node = expression;
  while (node.type === "ParenthesizedExpression" || node.type === "TSSatisfiesExpression" ||
    node.type === "TSNonNullExpression" || !keepAssertions && isAssertion(node)) {
    node = node.expression;
  }
  return node;
}

function definitionOf(sourceCode, identifier) {
  const definitions = resolveVariable(sourceCode, identifier)?.defs;
  return definitions?.length === 1 ? definitions[0] : null;
}

function localFunctionForCall(sourceCode, callee) {
  let target = unwrapExpression(callee);
  if (target.type === "Identifier") {
    const definition = definitionOf(sourceCode, target);
    if (definition?.type === "FunctionName") {
      return definition.node;
    }
    if (definition?.type !== "Variable" || !definition.node.init) {
      return null;
    }
    target = unwrapExpression(definition.node.init);
  }
  return isFunctionDefinition(target) ? target : null;
}

function variableTypeAnnotation(sourceCode, variable) {
  const [definition] = variable.defs;
  if (definition.type === "Variable" && definition.node.id.type === "Identifier") {
    return definition.node.id.typeAnnotation?.typeAnnotation;
  }
  if (definition.type === "Parameter" && isFunctionDefinition(definition.node)) {
    const parameter = definition.node.params.find((item) =>
      functionParameterBindingName(item, sourceCode) === variable.name);
    return parameter && functionParameterTypeAnnotation(parameter)?.typeAnnotation;
  }
}

function isKnownEvidenceExpression(node) {
  return node.type === "ObjectExpression" || node.type === "ArrayExpression" ||
    node.type === "ArrowFunctionExpression" || node.type === "FunctionExpression" ||
    node.type === "ClassExpression" || node.type === "NewExpression" ||
    node.type === "Literal" || node.type === "TemplateLiteral" || node.type === "UnaryExpression";
}

// Predicate calls can discard information from annotations as well as const initializers.
function hasKnownEvidence(sourceCode, expression, argumentBindings) {
  const visited = new Set();
  let current = expression;
  while (current) {
    const node = unwrapExpression(current, argumentBindings !== undefined);
    if (argumentBindings && isAssertion(node)) {
      return classifyUnsafeDictionaryValue(node.typeAnnotation, argumentBindings) === null;
    }
    if (argumentBindings && node.type === "CallExpression") {
      const result = localFunctionForCall(sourceCode, node.callee)?.returnType?.typeAnnotation;
      return result !== undefined && classifyUnsafeDictionaryValue(result, argumentBindings) === null;
    }
    if (node.type !== "Identifier") {
      return isKnownEvidenceExpression(node);
    }
    const variable = resolveVariable(sourceCode, node);
    if (variable?.defs.length !== 1 || visited.has(variable)) {
      return false;
    }
    if (argumentBindings) {
      const type = variableTypeAnnotation(sourceCode, variable);
      if (type) {
        return classifyUnsafeDictionaryValue(type, argumentBindings) === null;
      }
    }
    visited.add(variable);
    current = constDeclarator(variable)?.init;
  }
  return false;
}

function typePredicateSubjectIndex(sourceCode, owner) {
  const predicate = owner.returnType?.typeAnnotation;
  if (predicate?.type !== "TSTypePredicate" || predicate.parameterName.type !== "Identifier") {
    return null;
  }
  const predicateParameterName = predicate.parameterName.name;
  const index = owner.params.findIndex((parameter) => functionParameterBindingName(parameter, sourceCode) === predicateParameterName);
  return index === -1 ? null : index;
}
function sourceKeyName(sourceCode, key) {
  if (key.type === "Identifier" || key.type === "PrivateIdentifier")
    return key.name;
  if (key.type === "Literal")
    return String(key.value);
  return sourceCode.getText(key);
}
function functionName(sourceCode, owner) {
  if (owner === null)
    return "anonymous function";
  if (owner.id !== null)
    return owner.id.name;
  const parent = owner.parent;
  if (parent.type === "VariableDeclarator" && parent.id.type === "Identifier")
    return parent.id.name;
  if (parent.type === "MethodDefinition")
    return sourceKeyName(sourceCode, parent.key);
  return "anonymous function";
}
function isEmptyObjectExpression(expression) {
  const unwrapped = unwrapExpression(expression);
  return unwrapped.type === "ObjectExpression" && unwrapped.properties.length === 0;
}
function isDictionaryAccumulatorTarget(destination) {
  return destination === "open dictionary" || destination === "generic container";
}
export const noKnownValueWideningRule = {
  meta: {
    type: "problem",
    docs: {
      description: "Disallow syntactically established values from flowing into explicitly broad or anonymous target types that discard useful evidence."
    },
    messages: {
      widening: "The explicit {{target}} type on {{subject}} discards known type evidence. Keep inference, validate with `satisfies`, or use a named owner contract."
    }
  },
  create(context) {
    const environment = sourceBindings(context.sourceCode);
    const reportFlow = (expression, destination, subject) => {
      if (destination === null)
        return;
      if (isDictionaryAccumulatorTarget(destination) && isEmptyObjectExpression(expression)) {
        return;
      }
      if (!hasKnownEvidence(context.sourceCode, expression))
        return;
      context.report({
        node: expression,
        messageId: "widening",
        data: { subject, target: destination }
      });
    };
    const targetFromAnnotation = (annotation) =>
      annotation ? classifyWideningTarget(annotation.typeAnnotation, environment) : null;
    const checkProperty = (node) => {
      if (node.value !== null) {
        reportFlow(node.value, targetFromAnnotation(node.typeAnnotation), `property \`${sourceKeyName(context.sourceCode, node.key)}\``);
      }
    };
    const checkAssertion = (node) => {
      if (!isAssertion(node.parent)) {
        reportFlow(node.expression, classifyWideningTarget(node.typeAnnotation, environment), "assertion");
      }
    };
    return {
      VariableDeclarator(node) {
        if (node.init === null || node.id.type !== "Identifier")
          return;
        reportFlow(node.init, targetFromAnnotation(node.id.typeAnnotation), `binding \`${node.id.name}\``);
      },
      PropertyDefinition: checkProperty,
      AccessorProperty: checkProperty,
      AssignmentExpression(node) {
        if (node.operator !== "=" || node.left.type !== "Identifier")
          return;
        const definition = definitionOf(context.sourceCode, node.left);
        if (definition?.type !== "Variable" || definition.node.id.type !== "Identifier") {
          return;
        }
        const declarator = definition.node;
        reportFlow(node.right, targetFromAnnotation(declarator.id.typeAnnotation), `binding \`${declarator.id.name}\``);
      },
      CallExpression(node) {
        const owner = localFunctionForCall(context.sourceCode, node.callee);
        if (owner === null)
          return;
        const parameterIndex = typePredicateSubjectIndex(context.sourceCode, owner);
        if (parameterIndex === null)
          return;
        const parameter = owner.params[parameterIndex];
        const argument = node.arguments[parameterIndex];
        if (parameter === undefined || argument === undefined || argument.type === "SpreadElement") {
          return;
        }
        const parameterAnnotation = functionParameterTypeAnnotation(parameter);
        if (parameterAnnotation === null || parameterAnnotation === undefined || !containsUnknownType(parameterAnnotation.typeAnnotation)) {
          return;
        }
        if (!hasKnownEvidence(context.sourceCode, argument, environment)) {
          return;
        }
        context.report({
          node: argument,
          messageId: "widening",
          data: {
            subject: `argument for parameter \`${functionParameterBindingName(parameter, context.sourceCode)}\` of \`${functionName(context.sourceCode, owner)}\``,
            target: "unknown"
          }
        });
      },
      ReturnStatement(node) {
        if (node.argument === null)
          return;
        const owner = enclosingFunction(node);
        reportFlow(node.argument, targetFromAnnotation(owner?.returnType), `return value of \`${functionName(context.sourceCode, owner)}\``);
      },
      ArrowFunctionExpression(node) {
        if (node.body.type === "BlockStatement")
          return;
        reportFlow(node.body, targetFromAnnotation(node.returnType), `return value of \`${functionName(context.sourceCode, node)}\``);
      },
      TSAsExpression: checkAssertion,
      TSTypeAssertion: checkAssertion
    };
  }
};
