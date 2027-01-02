import {
  durationMs,
  ExecutionCancelled,
  ExecutorError,
  type PublishAttemptLogs,
  type RateLimit,
} from "@loopy/core";
import type { EngineEvent } from "@loopy/core/engine";
import { Cause, Clock, Data, Deferred, Effect, Exit, Option, Queue } from "effect";
import { clockIso } from "../helpers";
import { subscribeWake } from "../subscription";
import { completionEvent, type Dispatch, type HostWork, sampleEvent, workId } from "../turn";
import type { ActivationOptions } from ".";

type WorkOptions = ActivationOptions & { token: string };

const dispatchResult = Effect.fnUntraced(function* (
  options: WorkOptions,
  work: Dispatch,
  cancel: AbortSignal,
  limit: RateLimit | undefined,
) {
  const { executionKey, attempt } = work;
  const receipt = yield* options.executor.lookup(executionKey, attempt);

  if (receipt.kind === "finished") {
    return completionEvent(work, receipt.result, yield* clockIso);
  }

  // A started attempt already passed admission. Execute waits for it instead of running it again.
  if (limit && receipt.kind === "none" && !cancel.aborted) {
    const at = yield* clockIso;

    const acquired = yield* options.store.acquireRateLimit(
      limit.key,
      limit.limit,
      durationMs(limit.window),
      at,
    );

    if (!acquired.ok) {
      return {
        kind: "rate_limited",
        executionKey,
        attempt,
        retryAt: acquired.retryAt,
        at,
      } satisfies EngineEvent;
    }
  }

  const onLogs: PublishAttemptLogs = (index, logs) =>
    Effect.flatMap(clockIso, (at) =>
      options.store.appendAttemptLogs({
        executionKey,
        attempt,
        token: options.token,
        index,
        logs,
        at,
      }),
    ).pipe(Effect.mapError((cause) => new ExecutorError({ operation: "execute", cause })));

  const result = yield* Effect.scoped(
    Effect.flatMap(Effect.abortSignal, (signal) =>
      options.executor.execute(
        executionKey,
        attempt,
        work.spec,
        AbortSignal.any([signal, cancel]),
        onLogs,
      ),
    ),
  );

  return completionEvent(work, result, yield* clockIso);
});

type WorkError = Effect.Error<ReturnType<typeof dispatchResult>>;

export class ActivationWorkCleanupFailed extends Data.TaggedError("ActivationWorkCleanupFailed")<{
  runId: string;
  primary: Exit.Exit<unknown, unknown>;
  attempts: readonly Exit.Exit<EngineEvent, WorkError>[];
}> {}

type Message =
  | { kind: "completion"; id: string; exit: Exit.Exit<EngineEvent, WorkError> }
  | { kind: "wake" };

type Pending = {
  cancel?: AbortController;
  exit?: Exit.Exit<EngineEvent, WorkError>;
};

const retryDue = Effect.map(clockIso, (at): EngineEvent => ({ kind: "retry_due", at }));

export const makeActivationWork = Effect.fnUntraced(function* (options: WorkOptions) {
  const inbox = yield* Queue.unbounded<Message>();
  const pending = new Map<string, Pending>();
  const limits = new Map<string, RateLimit>();

  for (const node of options.graph.nodes) {
    if ((node.kind === "code" || node.kind === "command") && node.rateLimit) {
      limits.set(node.id, node.rateLimit);
    }
  }

  let wakeQueued = false;

  function wake() {
    if (!wakeQueued) {
      wakeQueued = true;
      Queue.offerUnsafe(inbox, { kind: "wake" });
    }
  }

  yield* subscribeWake(options.store, options.runId, wake);

  if (options.stopping !== undefined) {
    yield* Deferred.await(options.stopping).pipe(
      Effect.andThen(Effect.sync(wake)),
      Effect.forkScoped,
    );
  }

  // The reducer emits a rehydrated attempt's dispatch before its abort, so the abort finds it.
  const dispatch = Effect.fnUntraced(function* (effects: readonly HostWork[], draining: boolean) {
    for (const work of effects) {
      const id = workId(work);

      if (work.kind === "abort") {
        pending.get(id)?.cancel?.abort(new ExecutionCancelled());
        continue;
      }

      if (draining || pending.has(id)) {
        continue;
      }

      const task: Pending = {};
      let effect: Effect.Effect<EngineEvent, WorkError>;

      if (work.kind === "sample") {
        effect = Effect.map(clockIso, (at) => sampleEvent(work, at));
      } else {
        task.cancel = new AbortController();
        effect = dispatchResult(
          options,
          work,
          task.cancel.signal,
          limits.get(work.executionKey.nodeId),
        );
      }

      pending.set(id, task);
      yield* effect.pipe(
        Effect.onExit((exit) =>
          Effect.sync(() => {
            task.cancel = undefined;
            task.exit = exit;
            Queue.offerUnsafe(inbox, { kind: "completion", id, exit });
          }),
        ),
        Effect.forkScoped,
      );
    }
  });

  const next = Effect.fnUntraced(function* (cancelling: boolean, deadline: string | null) {
    if (deadline !== null && Queue.sizeUnsafe(inbox) === 0) {
      const delay = Date.parse(deadline) - (yield* Clock.currentTimeMillis);

      // Peek so a timeout concurrent with a completion cannot consume and lose the message.
      if (delay <= 0 || Option.isNone(yield* Queue.peek(inbox).pipe(Effect.timeoutOption(delay)))) {
        return yield* retryDue;
      }
    }

    if (pending.size === 0 && !wakeQueued && !cancelling) {
      return yield* Effect.die(new Error("Active run has no pending execution."));
    }

    const message = yield* Queue.take(inbox);

    if (message.kind === "wake") {
      wakeQueued = false;

      return yield* retryDue;
    }

    pending.delete(message.id);

    return yield* message.exit;
  });

  const checkCleanup = (primary: Exit.Exit<unknown, unknown>) =>
    Effect.suspend(() => {
      const failures = [...pending.values()].flatMap(({ exit }) =>
        exit !== undefined && Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause)
          ? [exit]
          : [],
      );

      return failures.length === 0
        ? Effect.void
        : Effect.fail(
            new ActivationWorkCleanupFailed({
              runId: options.runId,
              primary,
              attempts: failures,
            }),
          );
    });

  return {
    dispatch,
    next,
    checkCleanup,
    get hasAdmittedWork() {
      return pending.size > 0;
    },
  };
});
