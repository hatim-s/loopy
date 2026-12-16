import { dirname } from "node:path";
import {
  type AttemptLog,
  attemptBudgetMs,
  type ExecutionKey,
  type ExecutionResult,
  type ExecutionSpec,
  type Executor,
  ExecutorError,
  type PublishAttemptLogs,
  specBundles,
} from "@loopy/core";
import { type Cause, Duration, Effect, Fiber, Queue } from "effect";
import {
  aborted,
  type CaptureOutput,
  KILL_GRACE_MS,
  SecretStore,
  spawnCaptured,
  workspaceRefusal,
} from "../os";
import { DIAGNOSTIC_TAIL_CHARS } from "./protocol";
import { FilesystemReceipts } from "./receipts";
import {
  MAX_WORKER_OUTPUT_BYTES,
  type WorkerOptions,
  type WorkerRequest,
  workerFailure,
  workerLog,
} from "./worker-protocol";
import { LIVE_WORKER } from "./worker-snapshot";

type Options = Pick<WorkerOptions, "home" | "workspace" | "mode"> & {
  bundlePath: (hash: string) => string;
  secrets: readonly string[];
  secretStore?: Pick<SecretStore, "values">;
  /** The worker file to spawn. A daemon passes its startup snapshot; others run the live module. */
  worker?: string;
};

type WorkerLimits = { signal: AbortSignal; timeoutMs: number };

// Retrying cannot fix these, and a retried infrastructure error would hold the run silently.
const refused = (message: string): ExecutionResult => ({
  kind: "failed",
  error: { code: "validation", message },
  exitCode: null,
  logs: [],
});

function waitForAbort(signal: AbortSignal) {
  return Effect.callback<never, ExecutorError>((resume) => {
    const stop = () =>
      resume(Effect.fail(new ExecutorError({ operation: "execute", cause: aborted(signal) })));

    if (signal.aborted) {
      stop();

      return;
    }

    signal.addEventListener("abort", stop, { once: true });

    return Effect.sync(() => signal.removeEventListener("abort", stop));
  });
}

function launchWorker(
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

function streamWorker(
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

export class LocalExecutor implements Executor {
  private readonly receipts: FilesystemReceipts;

  constructor(private readonly options: Options) {
    this.receipts = new FilesystemReceipts(options.home);
  }

  lookup = Effect.fn("LocalExecutor.lookup")(function* (
    this: LocalExecutor,
    key: ExecutionKey,
    attempt: number,
  ) {
    const receipt = yield* this.receipts.reconcile({ executionKey: key, attempt });

    return receipt.kind === "finished" ? receipt.receipt : receipt;
  });

  execute = Effect.fn("LocalExecutor.execute")(function* (
    this: LocalExecutor,
    key: ExecutionKey,
    attempt: number,
    spec: ExecutionSpec,
    signal: AbortSignal,
    onLogs?: PublishAttemptLogs,
  ) {
    const identity = { executionKey: key, attempt };
    const previous = yield* this.lookup(key, attempt);

    if (previous.kind === "finished") {
      return previous.result;
    }

    if (previous.kind === "started") {
      return (yield* this.receipts.settle(identity)).result;
    }

    if (signal.aborted) {
      return yield* Effect.fail(
        new ExecutorError({ operation: "execute", cause: aborted(signal) }),
      );
    }

    const bundles = yield* Effect.try({
      try: () =>
        Object.fromEntries(specBundles(spec).map((hash) => [hash, this.options.bundlePath(hash)])),
      catch: (cause) => new ExecutorError({ operation: "execute", cause }),
    });

    const { home, workspace, mode, secrets } = this.options;

    const refusal = yield* Effect.try({
      try: () => workspaceRefusal(workspace, { mode, loopyHome: home }),
      catch: (cause) => new ExecutorError({ operation: "execute", cause }),
    });

    if (refusal !== undefined) {
      return refused(refusal);
    }

    const secretStore = this.options.secretStore ?? new SecretStore(home);

    const budget = attemptBudgetMs(spec);

    const expired = () =>
      Effect.fail(
        new ExecutorError({
          operation: "secret",
          cause: new Error("Resolving secrets exceeded the attempt deadline."),
        }),
      );

    const [elapsed, resolved] = yield* secrets.length
      ? secretStore.values(secrets).pipe(
          Effect.map((env) => ({ kind: "resolved" as const, env })),
          // A secret removed after admission fails the step. The keyring errors stay retryable.
          Effect.catchIf(
            (error) => error.reason === "missing",
            (error) => Effect.succeed({ kind: "missing" as const, message: error.message }),
          ),
          Effect.mapError((cause) => new ExecutorError({ operation: "secret", cause })),
          Effect.raceFirst(waitForAbort(signal)),
          Effect.timeoutOrElse({ duration: budget, orElse: expired }),
          Effect.timed,
        )
      : Effect.succeed([Duration.zero, { kind: "resolved" as const, env: {} }] as const);

    if (resolved.kind === "missing") {
      return refused(resolved.message);
    }

    const { env } = resolved;
    const timeoutMs = budget - Math.floor(Duration.toMillis(elapsed));

    if (timeoutMs <= 0) {
      return yield* expired();
    }

    const request: WorkerRequest = {
      options: { home, workspace, mode, env, bundles },
      key,
      attempt,
      spec,
      streamLogs: onLogs !== undefined,
    };

    const worker = this.options.worker ?? LIVE_WORKER;

    const completed = yield* onLogs
      ? streamWorker(worker, request, { signal, timeoutMs }, onLogs)
      : launchWorker(worker, request, { signal, timeoutMs });

    const receipt = yield* this.receipts.reconcile(identity);

    if (receipt.kind === "finished" && receipt.source === "stored") {
      return receipt.receipt.result;
    }

    const failure = workerFailure(completed.output.stdout);

    // A trusted infrastructure report cannot reopen the reconciled attempt.
    if (failure !== undefined) {
      return yield* Effect.fail(
        new ExecutorError({ operation: failure.operation, cause: new Error(failure.message) }),
      );
    }

    if (completed.kind === "failure") {
      return yield* Effect.fail(
        new ExecutorError({ operation: "execute", cause: completed.cause }),
      );
    }

    if (receipt.kind === "finished") {
      return receipt.receipt.result;
    }

    return yield* Effect.fail(
      new ExecutorError({
        operation: "execute",
        cause: new Error(
          `Executor exited without a completion receipt. ${completed.output.stderr.slice(-DIAGNOSTIC_TAIL_CHARS)}`,
        ),
      }),
    );
  });
}
