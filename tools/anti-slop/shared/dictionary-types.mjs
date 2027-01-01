import { expandReference, typeReferenceName, visibleTypeAlias } from "./type-alias-resolution.mjs";

const TRANSPARENT_WRAPPERS = new Set(["Readonly", "Partial", "Required", "NonNullable"]);

function unwrapTransparentType(annotation) {
  let type = annotation;
  while (type.type === "TSParenthesizedType" || type.type === "TSTypeOperator" && type.operator === "readonly") {
    type = type.typeAnnotation;
  }
  return type;
}

function isEffectivelyEmptyMember(member) {
  return member.type === "TSPropertySignature" && member.optional && member.typeAnnotation &&
    unwrapTransparentType(member.typeAnnotation.typeAnnotation).type === "TSNeverKeyword";
}

function builtInName(reference, bindings) {
  return bindings.declarations.has(reference.typeName) ? null : typeReferenceName(reference);
}

export function classifyUnsafeDictionaryValue(type, bindings) {
  const current = unwrapTransparentType(type);
  const classify = (child) => classifyUnsafeDictionaryValue(child, bindings);
  switch (current.type) {
    case "TSUnknownKeyword":
      return "unknown";
    case "TSAnyKeyword":
      return "any";
    case "TSObjectKeyword":
      return "object";
    case "TSTypeLiteral":
      return current.members.every(isEffectivelyEmptyMember) ? "empty-object" : null;
    case "TSUnionType":
      return current.types.some((member) => classify(member) !== null) ? "union" : null;
    case "TSIntersectionType": {
      const values = current.types.map(classify);
      if (values.includes("any")) {
        return "any";
      }
      return values.includes(null) ? null : values[0] ?? null;
    }
    case "TSTypeReference": {
      if (TRANSPARENT_WRAPPERS.has(builtInName(current, bindings))) {
        const wrapped = current.typeArguments?.params[0];
        return wrapped ? classify(wrapped) : null;
      }
      const declaration = bindings.declarations.get(current.typeName);
      if (declaration?.type === "TSInterfaceDeclaration") {
        const empty = declaration.extends.length === 0 && declaration.body.body.every(isEffectivelyEmptyMember);
        return empty ? "empty-object" : null;
      }
      const expansion = expandReference(current, bindings);
      return expansion ? classifyUnsafeDictionaryValue(expansion.type, expansion.bindings) : null;
    }
    default:
      return null;
  }
}

export function classifyUnsafeDictionary(type, bindings) {
  const current = unwrapTransparentType(type);
  if (current.type === "TSTypeLiteral") {
    for (const member of current.members) {
      if (member.type === "TSIndexSignature" && member.typeAnnotation) {
        const unsafe = classifyUnsafeDictionaryValue(member.typeAnnotation.typeAnnotation, bindings);
        if (unsafe !== null) {
          return unsafe;
        }
      }
    }
    return null;
  }
  if (current.type === "TSMappedType") {
    return current.typeAnnotation ? classifyUnsafeDictionaryValue(current.typeAnnotation, bindings) : null;
  }
  if (current.type !== "TSTypeReference") {
    return null;
  }
  const name = builtInName(current, bindings);
  const [first, second] = current.typeArguments?.params ?? [];
  if (name === "Record") {
    return second ? classifyUnsafeDictionaryValue(second, bindings) : null;
  }
  if (TRANSPARENT_WRAPPERS.has(name) || name === "Pick" || name === "Omit") {
    return first ? classifyUnsafeDictionary(first, bindings) : null;
  }
  const expansion = expandReference(current, bindings);
  return expansion ? classifyUnsafeDictionary(expansion.type, expansion.bindings) : null;
}

function isBroadMappedKey(type, bindings) {
  const current = unwrapTransparentType(type);
  switch (current.type) {
    case "TSStringKeyword":
    case "TSNumberKeyword":
    case "TSSymbolKeyword":
      return true;
    case "TSUnionType":
      return current.types.some((member) => isBroadMappedKey(member, bindings));
    case "TSTypeReference": {
      if (builtInName(current, bindings) === "PropertyKey") {
        return true;
      }
      const expansion = expandReference(current, bindings);
      return expansion !== null && isBroadMappedKey(expansion.type, expansion.bindings);
    }
    default:
      return false;
  }
}

// A named object alias keeps its structure. Generic aliases can still hide open dictionaries.
export function classifyWideningTarget(type, bindings, throughAlias = false) {
  const current = unwrapTransparentType(type);
  switch (current.type) {
    case "TSUnknownKeyword":
      return "unknown";
    case "TSObjectKeyword":
      return "object";
    case "TSTypeLiteral":
      if (current.members.some((member) => member.type === "TSIndexSignature")) {
        return "open dictionary";
      }
      return !throughAlias && current.members.length > 0 ? "anonymous object" : null;
    case "TSMappedType":
      return !throughAlias || isBroadMappedKey(current.constraint, bindings) ? "open dictionary" : null;
    case "TSTypeReference": {
      const name = builtInName(current, bindings);
      const first = current.typeArguments?.params[0];
      if (TRANSPARENT_WRAPPERS.has(name)) {
        return first ? classifyWideningTarget(first, bindings, throughAlias) : null;
      }
      if (name === "Record") {
        return !first || isBroadMappedKey(first, bindings) ? "open dictionary" : null;
      }
      const expansion = expandReference(current, bindings);
      if (!expansion) {
        return null;
      }
      const resolved = classifyWideningTarget(expansion.type, expansion.bindings, true);
      if (!throughAlias && visibleTypeAlias(current, bindings)?.typeParameters?.params.length) {
        return resolved === "open dictionary" ? "generic container" : null;
      }
      return resolved;
    }
    default:
      return null;
  }
}
