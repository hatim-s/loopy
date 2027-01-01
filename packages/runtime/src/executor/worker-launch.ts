import {
  type AttemptLog,
  type ExecutionMode,
  ExecutorError,
  type PublishAttemptLogs,
} from "@loopy/core";
import { type Cause, Effect, Fiber, Queue } from "effect";
import { aborted } from "../os";
import { WorkerClient, type WorkerLimits } from "./worker-client";
import type { ForwardBatch, WorkerRequest } from "./worker-protocol";
import { LIVE_WORKER } from "./worker-snapshot";

/** Owned by a single run activation. It never holds a worker open between activations. */
export class WorkerPool {
  private readonly workers = new Set<WorkerClient>();

  constructor(
    private readonly entry: string,
    private readonly mode: ExecutionMode,
  ) {}

  close() {
    return Effect.promise(() => Promise.all([...this.workers].map((worker) => worker.close())));
  }

  private acquire(runId: string) {
    for (const worker of this.workers) {
      if (worker.runId === runId && worker.available) {
        return worker;
      }
    }

    const worker = new WorkerClient(this.entry, this.mode, runId);
    this.workers.add(worker);
    void worker.closed.then(() => this.workers.delete(worker));

    return worker;
  }

  launch(request: WorkerRequest, limits: WorkerLimits, log?: ForwardBatch) {
    return Effect.callback<ExecutorError | undefined>((resume) => {
      if (limits.signal.aborted) {
        resume(
          Effect.succeed(
            new ExecutorError({ operation: "execute", cause: aborted(limits.signal) }),
          ),
        );

        return;
      }

      try {
        return this.acquire(request.key.runId).request(request, limits, log, (error) =>
          resume(Effect.succeed(error)),
        );
      } catch (cause) {
        resume(Effect.succeed(new ExecutorError({ operation: "execute", cause })));
      }
    });
  }
}

export const openWorkerPool = (entry: string, mode: ExecutionMode) =>
  Effect.acquireRelease(
    Effect.sync(() => new WorkerPool(entry, mode)),
    (pool) => pool.close(),
  );

export function runWorker(
  worker: WorkerPool | undefined,
  request: WorkerRequest,
  limits: WorkerLimits,
  publish?: PublishAttemptLogs,
) {
  return Effect.scoped(
    Effect.gen(function* () {
      const pool = worker ?? (yield* openWorkerPool(LIVE_WORKER, request.options.mode));

      if (!publish) {
        return yield* pool.launch(request, limits);
      }

      // The worker's log budget bounds this queue even if the store is slower than IPC.
      const queue = yield* Queue.unbounded<AttemptLog, Cause.Done>();

      const child = yield* pool
        .launch(request, limits, (logs) => Queue.offerAllUnsafe(queue, logs))
        .pipe(Effect.ensuring(Queue.end(queue)), Effect.forkScoped);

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
