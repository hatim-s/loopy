import { type Diagnostic, type DiagnosticCode, isReservedGraphName } from "@loopy/core";

export class GraphBuildError extends Error {
  constructor(readonly diagnostic: Diagnostic) {
    super(diagnostic.message);
    this.name = "GraphBuildError";
  }
}

export function refuse(code: DiagnosticCode, message: string): never {
  throw new GraphBuildError({ code, message, node: null });
}

export function validateLabel(label: string): void {
  if (isReservedGraphName(label)) {
    refuse("reserved_name", `Label "${label}" is reserved`);
  }
}
