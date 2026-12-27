import {
  attemptBudgetMs,
  type ExecutionKey,
  type ExecutionResult,
  type ExecutionSpec,
  type Executor,
  ExecutorError,
  isCancelRequest,
  type PublishAttemptLogs,
  type SecretDeclaration,
  specBundles,
} from "@loopy/core";
import { Duration, Effect } from "effect";
import { aborted, SecretStore, workspaceRefusal } from "../os";
import { DIAGNOSTIC_TAIL_CHARS } from "./protocol";
import { FilesystemReceipts } from "./receipts";
import { launchWorker, streamWorker } from "./worker-launch";
import { type WorkerOptions, type WorkerRequest, workerFailure } from "./worker-protocol";
import { LIVE_WORKER } from "./worker-snapshot";

type Options = Pick<WorkerOptions, "home" | "workspace" | "mode"> & {
  bundlePath: (hash: string) => string;
  secrets: readonly SecretDeclaration[];
  secretStore?: Pick<SecretStore, "values">;
  /** The worker file to spawn. A daemon passes its startup snapshot; others run the live module. */
  worker?: string;
};

// Retrying cannot fix these, and a retried infrastructure error would hold the run silently.
const refused = (message: string): ExecutionResult => ({
  kind: "failed",
  error: { code: "validation", message },
  exitCode: null,
  logs: [],
});

// A new object per call, so a caller that changes its result cannot change the next one.
function notStarted(): ExecutionResult {
  return {
    kind: "failed",
    error: { code: "cancelled", message: "Cancelled before the step started." },
    exitCode: null,
    logs: [],
  };
}

const CANCELLED_WHILE_RUNNING = {
  code: "uncertain",
  message:
    "Cancelled while running. The step may have had side effects. Inspect the workspace before running it again.",
} as const;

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

    // An attempt started by an earlier daemon is waited for even on cancel: its worker's PID may
    // have been reused, so it is never signalled from here.
    if (previous.kind === "started") {
      return (yield* this.receipts.settle(identity)).result;
    }

    if (isCancelRequest(signal)) {
      return notStarted();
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
          Effect.catchIf(
            () => isCancelRequest(signal),
            () => Effect.succeed({ kind: "cancelled" as const }),
          ),
          Effect.timed,
        )
      : Effect.succeed([Duration.zero, { kind: "resolved" as const, env: {} }] as const);

    if (resolved.kind === "missing") {
      return refused(resolved.message);
    }

    if (resolved.kind === "cancelled") {
      return notStarted();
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

    // The worker group was signalled and has exited. Its receipt says how far the step got.
    if (isCancelRequest(signal)) {
      const receipt = yield* this.receipts.reconcile(identity, CANCELLED_WHILE_RUNNING);

      if (receipt.kind === "finished") {
        return receipt.receipt.result;
      }

      return receipt.kind === "none"
        ? notStarted()
        : (yield* this.receipts.settle(identity)).result;
    }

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
