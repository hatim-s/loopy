import { dirname } from "node:path";
import type { AttemptLog, PublishAttemptLogs } from "@loopy/core";
import { type Cause, Effect, Fiber, Queue } from "effect";
import { type CaptureOutput, KILL_GRACE_MS, spawnCaptured } from "../os";
import { MAX_WORKER_OUTPUT_BYTES, type WorkerRequest, workerLog } from "./worker-protocol";

type WorkerLimits = { signal: AbortSignal; timeoutMs: number };

export function launchWorker(
  worker: string,
  request: WorkerRequest,
  limits: WorkerLimits,
  onOutput?: CaptureOutput,
) {
  return spawnCaptured(
    {
      program: process.execPath,
      args: ["--no-env-file", worker],
      cwd: dirname(worker),
      env: request.options.mode === "full" ? process.env : { PATH: process.env.PATH },
      stdin: JSON.stringify(request),
    },
    {
      ...limits,
      maxOutputBytes: MAX_WORKER_OUTPUT_BYTES,
      // Let the worker escalate its own process group and persist its receipt first.
      killGraceMs: KILL_GRACE_MS * 2,
      onOutput,
    },
  ).pipe(
    Effect.map((output) => ({ kind: "output" as const, output })),
    Effect.catchTag("CommandExecutionError", (cause) =>
      Effect.succeed({ kind: "failure" as const, cause, output: cause.output }),
    ),
  );
}

function readWorkerLogs(offer: (log: AttemptLog) => void): CaptureOutput {
  const decoder = new TextDecoder("utf-8");
  let pending = "";
  let stopped = false;

  return (stream, bytes) => {
    if (stream !== "stdout" || stopped) {
      return;
    }

    const lines = (pending + decoder.decode(bytes, { stream: true })).split("\n");

    pending = lines.pop() ?? "";

    for (const line of lines) {
      const log = workerLog(line);

      // A terminal error frame or invalid record ends live delivery. The receipt fills any gap.
      if (!log) {
        stopped = true;
        pending = "";

        return;
      }

      offer(log);
    }
  };
}

export function streamWorker(
  worker: string,
  request: WorkerRequest,
  limits: WorkerLimits,
  publish: PublishAttemptLogs,
) {
  return Effect.scoped(
    Effect.gen(function* () {
      // The capture limit bounds queued records while the store is slower than the worker pipe.
      const queue = yield* Queue.unbounded<AttemptLog, Cause.Done>();
      const read = readWorkerLogs((log) => Queue.offerUnsafe(queue, log));

      const child = yield* launchWorker(worker, request, limits, read).pipe(
        Effect.ensuring(Queue.end(queue)),
        Effect.forkScoped,
      );

      let index = 0;

      yield* Effect.forever(
        Effect.gen(function* () {
          const logs = yield* Queue.takeAll(queue);
          yield* publish(index, logs);
          index += logs.length;
        }),
      ).pipe(
        Effect.catchTag("Done", () => Effect.void),
        // Completed receipts remain authoritative if a live store write fails.
        Effect.catchTag("ExecutorError", () => Effect.void),
      );

      return yield* Fiber.join(child);
    }),
  );
}
