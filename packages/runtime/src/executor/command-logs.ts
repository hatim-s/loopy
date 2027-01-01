import { LogBuffer, MAX_LOG_BYTES } from "@loopy/core";
import type { CapturedStream, CaptureOutput, secretRedactor } from "../os";
import type { ForwardLog } from "./worker-protocol";

type Redact = ReturnType<typeof secretRedactor>;

const CHUNK_CHARS = 1024;

export function commandLogs(redact: Redact, forward?: ForwardLog, logs = new LogBuffer()) {
  let full = false;

  const open = () => ({
    decoder: new TextDecoder("utf-8", { ignoreBOM: true }),
    redact: redact.stream(MAX_LOG_BYTES),
  });

  const streams = { stdout: open(), stderr: open() };

  function append(message: CapturedStream, text: string) {
    let start = 0;

    while (!full && start < text.length) {
      let end = Math.min(start + CHUNK_CHARS, text.length);
      const last = text.charCodeAt(end - 1);

      if (end < text.length && last >= 0xd800 && last <= 0xdbff) {
        end -= 1;
      }

      let log = { message, data: text.slice(start, end) };

      if (!logs.tryAppend(log, 64)) {
        log = { message, data: " [truncated]" };
        logs.append(log);
        full = true;
      }

      forward?.(log);
      start = end;
    }
  }

  const capture: CaptureOutput = (name, bytes) => {
    if (!full) {
      const stream = streams[name];

      append(name, stream.redact.push(stream.decoder.decode(bytes, { stream: true })));
    }
  };

  function finish(partial: boolean) {
    for (const name of ["stdout", "stderr"] as const) {
      if (full) {
        break;
      }

      const stream = streams[name];
      const last = partial ? "" : stream.redact.push(stream.decoder.decode());

      append(name, last + stream.redact.finish(partial));
    }

    return logs.records;
  }

  return { capture, finish };
}
