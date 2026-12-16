import { ExecutorError, type PublishAttemptLogs } from "@loopy/core";
import type { EngineEvent } from "@loopy/core/engine";
import { Cause, Clock, Data, Deferred, Effect, Exit, Queue } from "effect";
import { clockIso } from "../helpers";
import { subscribeStore } from "../subscription";
import {
  admitDispatch,
  completionEvent,
  type Dispatch,
  type HostWork,
  sampleEvent,
  workId,
} from "../turn";
import type { ActivationOptions } from ".";

type WorkOptions = ActivationOptions & { token: string };

function dispatchResult(options: WorkOptions, work: Dispatch) {
  return Effect.gen(function* () {
    const receipt = yield* options.executor.lookup(work.executionKey, work.attempt);

    if (receipt.kind === "finished") {
      return completionEvent(work, receipt.result, yield* clockIso);
    }

    // A started attempt was admitted before. Execute waits for it instead of running it again.
    if (receipt.kind === "none") {
      const denial = yield* admitDispatch({ ...options, dispatch: work, at: yield* clockIso });

      if (denial) {
        return denial;
      }
    }

    const onLogs: PublishAttemptLogs = (index, logs) =>
      Effect.gen(function* () {
        yield* options.store.appendAttemptLogs({
          executionKey: work.executionKey,
          attempt: work.attempt,
          token: options.token,
          index,
          logs,
          at: yield* clockIso,
        });
      }).pipe(Effect.mapError((cause) => new ExecutorError({ operation: "execute", cause })));

    const result = yield* Effect.scoped(
      Effect.flatMap(Effect.abortSignal, (signal) =>
        options.executor.execute(work.executionKey, work.attempt, work.spec, signal, onLogs),
      ),
    );

    return completionEvent(work, result, yield* clockIso);
  });
}

function perform(options: WorkOptions, work: HostWork) {
  return work.kind === "dispatch"
    ? dispatchResult(options, work)
    : Effect.map(clockIso, (at) => sampleEvent(work, at));
}

function retryWhenDue(at: string) {
  return Effect.gen(function* () {
    yield* Effect.sleep(Math.max(0, Date.parse(at) - (yield* Clock.currentTimeMillis)));

    return { kind: "retry_due", at: yield* clockIso } satisfies EngineEvent;
  });
}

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
  kind: "work" | "timer";
  exit?: Exit.Exit<EngineEvent, WorkError>;
};

export const makeActivationWork = (options: WorkOptions) =>
  Effect.gen(function* () {
    const inbox = yield* Queue.unbounded<Message>();
    const pending = new Map<string, Pending>();
    let wakeQueued = false;

    yield* subscribeStore(options.store, (events) => {
      if (
        !wakeQueued &&
        events.some(
          (event) =>
            event.runId === options.runId &&
            ((event.entity === "hook" && event.kind === "resolved") ||
              (event.entity === "run" && event.kind === "pause_requested")),
        )
      ) {
        wakeQueued = true;
        Queue.offerUnsafe(inbox, { kind: "wake" });
      }
    });

    // One wake when the host stops, so a run waiting only on a retry timer releases at once.
    if (options.stopping !== undefined) {
      yield* Deferred.await(options.stopping).pipe(
        Effect.andThen(
          Effect.sync(() => {
            if (!wakeQueued) {
              wakeQueued = true;
              Queue.offerUnsafe(inbox, { kind: "wake" });
            }
          }),
        ),
        Effect.forkScoped,
      );
    }

    const start = (
      id: string,
      kind: Pending["kind"],
      effect: Effect.Effect<EngineEvent, WorkError>,
    ) =>
      Effect.gen(function* () {
        if (pending.has(id)) {
          return;
        }

        const task: Pending = { kind };
        pending.set(id, task);
        yield* effect.pipe(
          Effect.onExit((exit) =>
            Effect.sync(() => {
              task.exit = exit;
              Queue.offerUnsafe(inbox, { kind: "completion", id, exit });
            }),
          ),
          Effect.forkScoped,
        );
      });

    const dispatch = (effects: readonly HostWork[], deadline: string | null) =>
      Effect.gen(function* () {
        for (const work of effects) {
          yield* start(workId(work), "work", perform(options, work));
        }

        if (deadline !== null) {
          yield* start(`retry/${deadline}`, "timer", retryWhenDue(deadline));
        }
      });

    const next = Effect.gen(function* () {
      if (pending.size === 0 && !wakeQueued) {
        return yield* Effect.die(new Error("Active run has no pending execution."));
      }

      const message = yield* Queue.take(inbox);

      if (message.kind === "wake") {
        wakeQueued = false;

        return { kind: "retry_due", at: yield* clockIso } satisfies EngineEvent;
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

    const hasAdmittedWork = Effect.sync(() =>
      [...pending.values()].some((task) => task.kind === "work"),
    );

    return { dispatch, next, checkCleanup, hasAdmittedWork };
  });
