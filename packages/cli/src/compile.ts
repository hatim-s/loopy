import { resolve } from "node:path";
import type { CompilerDiagnostic } from "@loopy/compiler";
import { Effect } from "effect";
import { CliError, cliIO } from "./errors";

function diagnosticsError(diagnostics: readonly CompilerDiagnostic[]) {
  return new CliError({
    message: diagnostics
      .map(
        (value) => `${value.file}:${value.line}:${value.column} [${value.code}] ${value.message}`,
      )
      .join("\n"),
  });
}

export const compileFile = Effect.fn(function* (cwd: string, file: string) {
  const source = resolve(cwd, file);
  const { compile } = yield* cliIO(() => import("@loopy/compiler"));
  const result = yield* compile(source);

  if (!result.ok) {
    return yield* diagnosticsError(result.diagnostics);
  }

  return { source, ...result };
});
