import {
  checkPredicate,
  type Diagnostic,
  type DiagnosticCode,
  type Graph,
  graphTypeResolver,
  isReservedGraphName,
  type Predicate,
} from "@loopy/core";

export class GraphBuildError extends Error {
  constructor(readonly diagnostic: Diagnostic) {
    super(diagnostic.message);
    this.name = "GraphBuildError";
  }
}

export function refuse(code: DiagnosticCode, message: string): never {
  throw new GraphBuildError({ code, message, node: null });
}

export function validatePredicate(
  predicate: Predicate,
  graph: Pick<Graph, "input" | "nodes" | "edges">,
): void {
  const error = checkPredicate(predicate, graphTypeResolver(graph))[0];

  if (error) {
    throw new GraphBuildError({ ...error, node: null });
  }
}

export function validateLabel(label: string): void {
  if (isReservedGraphName(label)) {
    refuse("reserved_name", `Label "${label}" is reserved`);
  }
}
