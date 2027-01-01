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
  specBundleHash,
} from "@loopy/core";
import { Duration, Effect } from "effect";
import { aborted, checkedWorkspace, SecretStore } from "../os";
import { CANCELLED_WHILE_RUNNING, FilesystemReceipts } from "./receipts";
import { runWorker, type WorkerPool } from "./worker-launch";
import { executionError, type WorkerOptions, type WorkerRequest } from "./worker-protocol";

type Options = Pick<WorkerOptions, "home" | "workspace" | "mode"> & {
  bundlePath: (hash: string) => string;
  secrets: readonly SecretDeclaration[];
  secretStore?: Pick<SecretStore, "values">;
  /** A daemon shares its pinned worker pool for the lifetime of this activation. */
  worker?: WorkerPool;
};

function failed(code: "validation" | "cancelled", message: string): ExecutionResult {
  return { kind: "failed", error: { code, message }, exitCode: null, logs: [] };
}

const notStarted = () => failed("cancelled", "Cancelled before the step started.");

function waitForAbort(signal: AbortSignal) {
  return Effect.callback<never, ExecutorError>((resume) => {
    const stop = () => resume(Effect.fail(executionError(aborted(signal))));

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
      return yield* Effect.fail(executionError(aborted(signal)));
    }

    const hash = specBundleHash(spec);

    const bundles = yield* Effect.try({
      try: () => (hash === undefined ? {} : { [hash]: this.options.bundlePath(hash) }),
      catch: executionError,
    });

    const { home, workspace, mode, secrets } = this.options;

    const { refusal } = yield* Effect.try({
      try: () => checkedWorkspace(workspace, { mode, loopyHome: home }),
      catch: executionError,
    });

    if (refusal !== undefined) {
      return failed("validation", refusal);
    }

    const budget = attemptBudgetMs(spec);

    const expired = () =>
      Effect.fail(
        new ExecutorError({
          operation: "secret",
          cause: new Error("Resolving secrets exceeded the attempt deadline."),
        }),
      );

    const [elapsed, resolved] = yield* secrets.length
      ? (this.options.secretStore ?? new SecretStore(home)).values(secrets).pipe(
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
      return failed("validation", resolved.message);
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

    const failure = yield* runWorker(this.options.worker, request, { signal, timeoutMs }, onLogs);

    // A cancelled attempt has joined its author process or lost its worker.
    const cancelled = isCancelRequest(signal);

    const receipt = yield* this.receipts.reconcile(
      identity,
      cancelled ? CANCELLED_WHILE_RUNNING : undefined,
    );

    if (receipt.kind === "finished" && (cancelled || receipt.source === "stored")) {
      return receipt.receipt.result;
    }

    if (cancelled) {
      return receipt.kind === "none"
        ? notStarted()
        : (yield* this.receipts.settle(identity)).result;
    }

    if (failure) {
      return yield* failure;
    }

    if (receipt.kind === "finished") {
      return receipt.receipt.result;
    }

    return yield* executionError(new Error("Executor exited without a completion receipt."));
  });
}
