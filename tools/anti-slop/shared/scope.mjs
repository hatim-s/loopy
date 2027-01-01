const bindingsBySource = new WeakMap();

// Index the parser’s resolved references once per file, including shadowed names.
export function sourceBindings(sourceCode) {
  const cached = bindingsBySource.get(sourceCode);
  if (cached) {
    return cached;
  }

  const declarations = new Map();
  const variables = new Map();
  for (const scope of sourceCode.scopeManager.scopes) {
    for (const reference of scope.references) {
      if (reference.isValueReference !== false && reference.resolved) {
        variables.set(reference.identifier, reference.resolved);
      }
      if (!reference.isTypeReference || !reference.resolved?.defs.length) {
        continue;
      }
      const definitions = reference.resolved.defs.filter((definition) => definition.isTypeDefinition);
      if (definitions.length > 0) {
        // A merged declaration still hides a built-in.
        declarations.set(reference.identifier, definitions.length === 1 ? definitions[0].node : null);
      }
    }
  }
  const bindings = { variables, declarations, substitutions: new Map(), aliases: new Set() };
  bindingsBySource.set(sourceCode, bindings);
  return bindings;
}

export function resolveVariable(sourceCode, identifier) {
  return sourceBindings(sourceCode).variables.get(identifier) ?? null;
}

export function isReassigned(variable) {
  return variable.references.some((reference) => reference.isWrite() && !reference.init);
}

export function constDeclarator(variable) {
  const node = variable.defs.find((definition) => definition.type === "Variable")?.node;
  if (node?.type !== "VariableDeclarator" || !node.init || node.parent.kind !== "const" || isReassigned(variable)) {
    return null;
  }
  return node;
}

export function staticMemberName(node) {
  if (node.type !== "MemberExpression") {
    return null;
  }
  const property = node.property;
  if (!node.computed && property.type === "Identifier") {
    return property.name;
  }
  return node.computed && property.type === "Literal" ? String(property.value) : null;
}
