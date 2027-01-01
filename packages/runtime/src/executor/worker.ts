import { type AttemptLog, ExecutionCancelled } from "@loopy/core";
import { Effect } from "effect";
import { ExecutionWorker } from "./execution";
import {
  decodeMessage,
  type WorkerReply,
  type WorkerRequest,
  workerFailure,
} from "./worker-protocol";

const active = new Map<number, AbortController>();

let stopping = false;

function report(reply: WorkerReply) {
  if (process.connected) {
    try {
      process.send?.(reply);
    } catch {
      // The caller can die during a write. The receipt is still authoritative.
    }
  }
}

function stop() {
  stopping = true;

  for (const controller of active.values()) {
    controller.abort();
  }

  if (process.connected) {
    process.disconnect?.();
  }
}

async function run(id: number, request: WorkerRequest, signal: AbortSignal) {
  // Flush a burst as one IPC frame, without waiting for the next chunk or for exit.
  // The attempt budget caps both this batch and the sum of every batch for this id.
  let logs: AttemptLog[] = [];

  function flush() {
    if (logs.length > 0) {
      report({ kind: "logs", id, logs });
      logs = [];
    }
  }

  function forward(log: AttemptLog) {
    if (logs.push(log) === 1) {
      queueMicrotask(flush);
    }
  }

  const execute = new ExecutionWorker(request.options).execute(
    request.key,
    request.attempt,
    request.spec,
    signal,
    request.streamLogs ? forward : undefined,
  );

  const result = await Effect.runPromise(Effect.result(execute));
  flush();
  active.delete(id);
  report(result._tag === "Failure" ? workerFailure(id, result.failure) : { kind: "finished", id });
}

process.on("SIGTERM", stop);

process.on("SIGINT", stop);

// Losing the daemon closes IPC. Let every admitted attempt finish and publish its own receipt.
process.on("message", (input) => {
  if (stopping) {
    return;
  }

  const message = decodeMessage(input);
  const { id } = message;

  if (message.kind === "abort") {
    active.get(id)?.abort(message.cancel ? new ExecutionCancelled() : undefined);

    return;
  }

  if (active.has(id)) {
    throw new Error("Duplicate worker request.");
  }

  const controller = new AbortController();
  active.set(id, controller);
  void run(id, message.request, controller.signal).catch(stop);
});
