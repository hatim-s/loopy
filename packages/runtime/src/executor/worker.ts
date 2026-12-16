import { decodeBoundary } from "@loopy/contract";
import { Effect } from "effect";
import { ExecutionWorker } from "./execution";
import { encodeWorkerFailure, encodeWorkerLog, workerRequestSchema } from "./worker-protocol";

const request = await Bun.stdin
  .json()
  .then(decodeBoundary(workerRequestSchema))
  .catch(() => {
    throw new Error("Invalid executor request.");
  });

const controller = new AbortController();

let reportAvailable = true;

process.on("SIGTERM", () => controller.abort());

process.on("SIGINT", () => controller.abort());

process.stdout.on("error", () => {
  reportAvailable = false;
});

function report(frame: string) {
  if (reportAvailable) {
    try {
      process.stdout.write(frame);
    } catch {
      reportAvailable = false;
    }
  }
}

const execute = new ExecutionWorker(request.options).execute(
  request.key,
  request.attempt,
  request.spec,
  controller.signal,
  request.streamLogs ? (log) => report(encodeWorkerLog(log)) : undefined,
);

await Effect.runPromise(
  execute.pipe(
    Effect.catchTag("ExecutorError", (error) =>
      Effect.sync(() => {
        // Transport private diagnostics only. Never put Causes or secret values in a domain receipt.
        report(encodeWorkerFailure(error));
        process.exitCode = 1;
      }),
    ),
  ),
);
