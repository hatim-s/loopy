import type { ParseResult } from "oxc-parser";
import type { CompilerDiagnostic, CompilerDiagnosticCode } from "./types";

/** Index only the newlines we reach. A nested call can end before its parent. */
export function positions(source: string) {
  const breaks: number[] = [];
  let next = source.indexOf("\n");

  return (offset: number) => {
    while (next !== -1 && next < offset) {
      breaks.push(next);
      next = source.indexOf("\n", next + 1);
    }

    const end = Math.min(offset, source.length);
    const last = breaks.at(-1) ?? -1;

    if (last < end) {
      return { line: breaks.length + 1, column: end - last };
    }

    let low = 0;
    let high = breaks.length;

    while (low < high) {
      const middle = Math.floor((low + high) / 2);

      if ((breaks[middle] ?? source.length) < offset) {
        low = middle + 1;
      } else {
        high = middle;
      }
    }

    return { line: low + 1, column: end - (breaks[low - 1] ?? -1) };
  };
}

export function fileDiagnostic(file: string, code: CompilerDiagnosticCode, message: string) {
  return { code, message, file, line: 1, column: 1 };
}

export function moduleDiagnostics(
  file: string,
  source: string,
  parsed: ParseResult,
  diagnostics: CompilerDiagnostic[],
) {
  const locate = positions(source);

  const refuse = (at: { start: number }, code: CompilerDiagnosticCode, message: string) => {
    diagnostics.push({ code, message, file, ...locate(at.start) });
  };

  for (const error of parsed.errors) {
    refuse(error.labels[0] ?? { start: 0 }, "syntax_error", error.message);
  }

  return refuse;
}
