export function visibleTypeAlias(reference, bindings) {
  const declaration = bindings.declarations.get(reference.typeName);
  return declaration?.type === "TSTypeAliasDeclaration" ? declaration : null;
}

export function typeReferenceName(type) {
  return type.typeName.type === "Identifier" ? type.typeName.name : null;
}

export function expandReference(reference, bindings) {
  const declaration = bindings.declarations.get(reference.typeName);
  if (declaration?.type === "TSTypeParameter") {
    return bindings.substitutions.get(declaration) ?? null;
  }
  if (declaration?.type !== "TSTypeAliasDeclaration" || bindings.aliases.has(declaration)) {
    return null;
  }

  // Explicit arguments resolve at the use site. Defaults see earlier parameters.
  const aliases = new Set(bindings.aliases).add(declaration);
  let next = { ...bindings, aliases };
  const parameters = declaration.typeParameters?.params ?? [];
  for (const [index, parameter] of parameters.entries()) {
    const explicit = reference.typeArguments?.params[index];
    const type = explicit ?? parameter.default;
    if (!type) {
      return null;
    }
    const substitutions = new Map(next.substitutions);
    substitutions.set(parameter, { type, bindings: explicit ? bindings : next });
    next = { ...next, substitutions };
  }
  return { type: declaration.typeAnnotation, bindings: next };
}

export function resolvedTypeMatches(type, bindings, keyword, wrappers = []) {
  if (type.type === keyword) {
    return true;
  }
  const matches = (child) => resolvedTypeMatches(child, bindings, keyword, wrappers);
  if (type.type === "TSParenthesizedType") {
    return matches(type.typeAnnotation);
  }
  if (type.type === "TSUnionType") {
    return type.types.some(matches);
  }
  if (type.type !== "TSTypeReference") {
    return false;
  }

  const expansion = expandReference(type, bindings);
  if (expansion) {
    return resolvedTypeMatches(expansion.type, expansion.bindings, keyword, wrappers);
  }
  const argument = type.typeArguments?.params[0];
  return argument !== undefined && wrappers.includes(typeReferenceName(type)) && matches(argument);
}
