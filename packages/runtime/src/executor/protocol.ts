import { decodeJson, jsonSchema } from "@loopy/contract";
import {
  type AttemptLog,
  attemptLogSchema,
  type CommandSpec,
  type ExecutionResult,
  isString,
  type ParserInput,
} from "@loopy/core";
import { type CaptureOutput, type CommandExecutionError, redactValue } from "../os";
import type { ForwardLog } from "./worker-protocol";

const decodeAttemptLog = decodeJson(attemptLogSchema);

const decodeOutputJson = decodeJson(jsonSchema);

type Redact = (text: string, truncated?: boolean) => string;

/** Failure messages carry only the end of a stream, where the cause is usually printed. */
export const DIAGNOSTIC_TAIL_CHARS = 500;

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
      logs: AttemptLog[];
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
  const stdout = redact(raw.stdout);
  const stderr = redact(raw.stderr);

  if (!spec.okExitCodes.includes(raw.exitCode)) {
    return {
      kind: "finished",
      result: {
        kind: "failed",
        error: { code: "exit", message: exitMessage(raw.exitCode, stderr) },
        exitCode: raw.exitCode,
        logs,
      },
    };
  }

  if (spec.parse === null) {
    return {
      kind: "finished",
      result: { kind: "succeeded", output: { stdout, stderr, exitCode: raw.exitCode }, logs },
    };
  }

  // Parsers read the unredacted streams inside the same sandbox; their output is redacted later.
  return {
    kind: "parse",
    bundleHash: spec.parse.bundleHash,
    timeoutMs: spec.parse.timeoutMs,
    result: { stdout: raw.stdout, stderr: raw.stderr, exitCode: raw.exitCode },
    logs,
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

function parseRecord(line: string): AttemptLog | undefined {
  try {
    return decodeAttemptLog(line);
  } catch {
    return undefined;
  }
}

/**
 * Only whole log records are parsed. Everything else stays raw text, and consecutive raw lines
 * form one block so a secret spanning lines is still matched by the raw redactor.
 */
export function bundleLogs(redact: Redact, forward?: ForwardLog) {
  const logs: AttemptLog[] = [];
  const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
  let block: string[] = [];
  let pending = "";
  let offset = 0;

  function append(log: AttemptLog) {
    logs.push(log);
    forward?.(log);
  }

  function flush(cut: boolean) {
    const text = block.join("\n");
    block = [];

    if (text.trim()) {
      append({ message: "stderr", data: redact(text, cut) });
    }
  }

  function consume(line: string) {
    const record = parseRecord(line);

    if (!record) {
      block.push(line);

      return;
    }

    flush(false);
    append({ message: redact(record.message), data: redactValue(record.data, redact) });
  }

  const capture: CaptureOutput = (stream, bytes) => {
    if (stream === "stderr") {
      const lines = (pending + decoder.decode(bytes, { stream: true })).split("\n");
      pending = lines.pop() ?? "";

      for (const line of lines) {
        consume(line);
        offset += line.length + 1;
      }
    }
  };

  function finish(stderr: string, cut: boolean) {
    // The captured text already accounts for an incomplete UTF-8 sequence at a forced stop.
    for (const line of stderr.slice(offset).split("\n")) {
      consume(line);
    }

    flush(cut);

    return logs;
  }

  return { capture, finish };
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
  const logs = stderr.finish(raw.stderr, cut);
  const lastBreak = raw.stdout.trimEnd().lastIndexOf("\n");
  const output = parseOutput(raw.stdout.slice(lastBreak + 1));
  const stdout = output === undefined || failed ? raw.stdout : raw.stdout.slice(0, lastBreak + 1);

  if (stdout.trim()) {
    logs.push({ message: "stdout", data: redact(stdout, cut) });
  }

  if (failed) {
    const diagnostic = logs
      .map((log) => `${log.message}: ${isString(log.data) ? log.data : JSON.stringify(log.data)}`)
      .join("\n")
      .slice(-DIAGNOSTIC_TAIL_CHARS);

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
