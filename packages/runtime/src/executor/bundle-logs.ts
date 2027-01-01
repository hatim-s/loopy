import { decodeJson } from "@loopy/contract/worker";
import { type AttemptLog, attemptLogSchema, isString, LogBuffer } from "@loopy/core";
import type { CaptureOutput, Redact } from "../os";
import type { ForwardLog } from "./worker-protocol";

/** Failure messages carry only the end of a stream, where the cause is usually printed. */
export const DIAGNOSTIC_TAIL_CHARS = 500;

const decodeAttemptLog = decodeJson(attemptLogSchema);

function parseRecord(line: string): AttemptLog | undefined {
  if (!line.trimStart().startsWith("{")) {
    return undefined;
  }

  try {
    return decodeAttemptLog(line);
  } catch {
    return undefined;
  }
}

/**
 * Consecutive raw lines must be redacted together. Keep their range in the captured
 * text instead of allocating one object per line. Once the receipt fills up, only a
 * failed step needs the remaining stderr, for the end of its diagnostic.
 */
export function bundleLogs(redact: Redact, forward?: ForwardLog, logs = new LogBuffer()) {
  let pending = "";
  let offset = 0;
  let lineStart = 0;
  let diagnostic = "";

  function append(log: AttemptLog, live = true) {
    if (logs.append(log) && live) {
      forward?.(log);
    }

    const data = isString(log.data) ? log.data : JSON.stringify(log.data);
    const line = `${log.message}: ${data}`;
    diagnostic = (diagnostic ? `${diagnostic}\n${line}` : line).slice(-DIAGNOSTIC_TAIL_CHARS);
  }

  function raw(message: "stderr" | "stdout", text: string, cut: boolean) {
    if (text.trim()) {
      append({ message, data: redact(text, cut) }, message === "stderr");
    }
  }

  function consume(text: string, final: boolean, failed: boolean, cut: boolean) {
    let block = 0;

    while (!logs.full || failed) {
      const end = text.indexOf("\n", lineStart);

      if (end === -1 && !final) {
        break;
      }

      const record = parseRecord(text.slice(lineStart, end === -1 ? text.length : end));

      if (record) {
        if (lineStart > block) {
          raw("stderr", text.slice(block, lineStart - 1), false);
        }

        append({ message: redact(record.message), data: redact.value(record.data) });
        block = end === -1 ? text.length : end + 1;
      }

      if (end === -1) {
        raw("stderr", text.slice(block), cut);
        break;
      }

      lineStart = end + 1;
    }

    offset += block;
    lineStart -= block;
    pending = final || logs.full ? "" : text.slice(block);
  }

  const capture: CaptureOutput = (stream, text) => {
    if (stream === "stderr" && !logs.full) {
      consume(pending + text, false, false, false);
    }
  };

  function finish(stderr: string, stdout: string, failed: boolean, cut: boolean) {
    // The captured text already accounts for any incomplete UTF-8 sequence at a forced stop.
    consume(stderr.slice(offset), true, failed, cut);

    if (!logs.full || failed) {
      raw("stdout", stdout, cut);
    }

    return { logs: logs.records, diagnostic };
  }

  return { capture, finish };
}
