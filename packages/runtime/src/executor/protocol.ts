import { boundaryOptions, jsonSchema } from "@loopy/contract/worker";
import type {
  AttemptLog,
  CommandSpec,
  ExecutionError,
  ExecutionResult,
  ParserInput,
} from "@loopy/core";
import { Option, Schema } from "effect";
import type { Redact } from "../os";
import { bundleLogs, DIAGNOSTIC_TAIL_CHARS } from "./bundle-logs";

const decodeOutput = Schema.decodeOption(Schema.fromJsonString(jsonSchema), boundaryOptions);

/**
 * Source of the entry the compiler bundles around each code or parser module. It writes the
 * protocol this file decodes: stderr lines are `{message, data}` logs, the final stdout line
 * is the JSON result, and a parser bundle reads the command result.
 * Bun folds import.meta.main for virtual entrypoints, so the bundle compares its path.
 */
export function runnerSource(module: string, exportName: string, kind: "code" | "parser") {
  const invocation =
    kind === "code" ? "run(input, { workspace: process.cwd(), log })" : "run(input)";

  // Only built-in parsers use named exports. User modules must load after console capture.
  const source = JSON.stringify(module);

  const load =
    exportName === "default"
      ? `const {default: run} = await import(${source});`
      : `import {${exportName} as run} from ${source};`;

  return `
    import {fileURLToPath} from "node:url";
    const main = process.argv[1] === fileURLToPath(import.meta.url);
    const log = (message, data = null) => process.stderr.write(JSON.stringify({message, data}) + "\\n");
    if (main) {
      for (const method of ["log", "info", "debug", "warn", "error", "trace", "table", "dir"]) {
        console[method] = (...values) => log(values.map(String).join(" "));
      }
    }
    ${load}
    export default run;
    if (main) {
      try {
        const input = await Bun.stdin.json();
        const output = await ${invocation};
        process.stdout.write("\\n" + JSON.stringify(output ?? null) + "\\n");
      } catch (error) {
        log("Step failed", error instanceof Error ? error.message : String(error));
        process.exitCode = 1;
      }
    }
  `;
}

function exitMessage(exitCode: number, stderr: string) {
  return stderr
    ? `Command exited with code ${exitCode}: ${stderr.slice(-DIAGNOSTIC_TAIL_CHARS)}. Inspect stderr and correct the command.`
    : `Command exited with code ${exitCode}. Correct the command.`;
}

export function commandResult(
  spec: CommandSpec,
  raw: ParserInput,
  redact: Redact,
  logs: AttemptLog[],
  failure?: ExecutionError,
): ExecutionResult | { kind: "parse"; parser: NonNullable<CommandSpec["parse"]> } {
  if (failure) {
    return {
      kind: "failed",
      error: { code: failure.code, message: redact(failure.message) },
      exitCode: null,
      logs,
    };
  }

  if (!spec.okExitCodes.includes(raw.exitCode)) {
    return {
      kind: "failed",
      error: { code: "exit", message: exitMessage(raw.exitCode, redact(raw.stderr)) },
      exitCode: raw.exitCode,
      logs,
    };
  }

  if (spec.parse) {
    return { kind: "parse", parser: spec.parse };
  }

  return {
    kind: "succeeded",
    output: { stdout: redact(raw.stdout), stderr: redact(raw.stderr), exitCode: raw.exitCode },
    logs,
  };
}

export function bundleResult(
  raw: ParserInput,
  redact: Redact,
  failure?: ExecutionError,
  stderr = bundleLogs(redact),
): ExecutionResult {
  // A killed process can stop mid-write, so the end of each stream may hold part of a secret.
  const cut = failure !== undefined;
  const failed = cut || raw.exitCode !== 0;
  const start = failed ? raw.stdout.length : raw.stdout.trimEnd().lastIndexOf("\n") + 1;
  const output = failed ? undefined : Option.getOrUndefined(decodeOutput(raw.stdout.slice(start)));
  const stdout = output === undefined ? raw.stdout : raw.stdout.slice(0, start);

  const { logs, diagnostic } = stderr.finish(raw.stderr, stdout, failed, cut);

  if (failed) {
    return {
      kind: "failed",
      error: {
        code: failure?.code ?? "execution",
        message: `${failure ? redact(failure.message) : `Step exited with code ${raw.exitCode}.`} ${diagnostic}`,
      },
      exitCode: failure ? null : raw.exitCode,
      logs,
    };
  }

  return output === undefined
    ? {
        kind: "failed",
        error: { code: "protocol", message: "Bundle stdout must end with one JSON result line." },
        exitCode: null,
        logs,
      }
    : { kind: "succeeded", output: redact.value(output), logs };
}
