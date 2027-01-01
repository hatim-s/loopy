import { decodeJson, jsonSchema } from "@loopy/contract/worker";
import {
  type AttemptLog,
  type CommandSpec,
  type ExecutionResult,
  type ParserInput,
} from "@loopy/core";
import { type CommandExecutionError, redactValue } from "../os";
import { bundleLogs, DIAGNOSTIC_TAIL_CHARS, type Redact } from "./bundle-logs";

export { bundleLogs };

const decodeOutputJson = decodeJson(jsonSchema);

type FailureCode = Extract<ExecutionResult, { kind: "failed" }>["error"]["code"];

/**
 * Source of the entry the compiler bundles around each code or parser module. It writes the
 * protocol this file decodes: stderr lines are `{message, data}` logs, the final stdout line
 * is the JSON result, and a parser bundle reads the command result commandResult hands it.
 * Bun folds import.meta.main for virtual entrypoints, so the bundle compares its path.
 */
export function runnerSource(module: string, exportName: string, kind: "code" | "parser") {
  const invocation =
    kind === "code" ? "run(input, { workspace: process.cwd(), log })" : "run(input)";

  return `
    import {fileURLToPath} from "node:url";
    const main = process.argv[1] === fileURLToPath(import.meta.url);
    const log = (message, data = null) => process.stderr.write(JSON.stringify({message, data}) + "\\n");
    if (main) {
      for (const method of ["log", "info", "debug", "warn", "error", "trace", "table", "dir"]) {
        console[method] = (...values) => log(values.map(String).join(" "));
      }
    }
    const {${exportName}: run} = await import(${JSON.stringify(module)});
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

export type CommandStep =
  | { kind: "finished"; result: ExecutionResult }
  | {
      kind: "parse";
      bundleHash: string;
      timeoutMs: number;
      result: ParserInput;
    };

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
): CommandStep {
  if (!spec.okExitCodes.includes(raw.exitCode)) {
    return {
      kind: "finished",
      result: {
        kind: "failed",
        error: { code: "exit", message: exitMessage(raw.exitCode, redact(raw.stderr)) },
        exitCode: raw.exitCode,
        logs,
      },
    };
  }

  if (spec.parse === null) {
    return {
      kind: "finished",
      result: {
        kind: "succeeded",
        output: { stdout: redact(raw.stdout), stderr: redact(raw.stderr), exitCode: raw.exitCode },
        logs,
      },
    };
  }

  // Parsers read the unredacted streams inside the same sandbox; their output is redacted later.
  return {
    kind: "parse",
    bundleHash: spec.parse.bundleHash,
    timeoutMs: spec.parse.timeoutMs,
    result: raw,
  };
}

export function stoppedCode(reason: CommandExecutionError["reason"]): FailureCode {
  return reason === "output_limit" ? "output_limit" : "execution";
}

export function stoppedResult(
  stopped: Pick<CommandExecutionError, "reason" | "message">,
  redact: Redact,
  logs: AttemptLog[],
): ExecutionResult {
  return {
    kind: "failed",
    error: { code: stoppedCode(stopped.reason), message: redact(stopped.message) },
    exitCode: null,
    logs,
  };
}

function parseOutput(line: string) {
  try {
    return decodeOutputJson(line);
  } catch {
    return undefined;
  }
}

export function bundleResult(
  raw: ParserInput,
  redact: Redact,
  failure?: { code: FailureCode; message: string },
  stderr = bundleLogs(redact),
): ExecutionResult {
  // A killed process can stop mid-write, so the end of each stream may hold part of a secret.
  const cut = failure !== undefined;
  const failed = cut || raw.exitCode !== 0;
  const lastBreak = failed ? -1 : raw.stdout.trimEnd().lastIndexOf("\n");
  const output = failed ? undefined : parseOutput(raw.stdout.slice(lastBreak + 1));
  const stdout = output === undefined ? raw.stdout : raw.stdout.slice(0, lastBreak + 1);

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
    : { kind: "succeeded", output: redactValue(output, redact), logs };
}
