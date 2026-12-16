import type { RunRecord, Store } from "@loopy/core";
import { Cause, Clock, Deferred, Effect, Queue, Scope, Semaphore } from "effect";
import { activateRun, type Prepare } from "./daemon-activation";
import { clockIso } from "./helpers";
import { ActivationPool } from "./pool";
import { fireDueSchedules, type ScheduleFiringOptions } from "./schedules";
import { subscribeStore } from "./subscription";

export type DaemonOptions = {
  store: Store;
  prepare: Prepare;
  concurrency: number;
  definitionFor: ScheduleFiringOptions["definitionFor"];
  onError?: (cause: Cause.Cause<unknown>, run?: RunRecord) => void;
};

const PRUNE_INTERVAL_MS = 3_600_000;

const IDLE_POLL_MS = 5000;

const MIN_BACKOFF_MS = 1000;

const MAX_BACKOFF_MS = 5000;

export const makeDaemon = (options: DaemonOptions) =>
  Effect.gen(function* () {
    // Workers must outlive the parent scope closing while its shutdown finalizer drains them.
    const workerScope = yield* Scope.fork(yield* Effect.scope);
    const inbox = yield* Queue.sliding<void>(1);
    const lock = yield* Semaphore.make(1);
    const { store } = options;

    const wake = Effect.sync(() => {
      Queue.offerUnsafe(inbox, undefined);
    });

    let stopped = false;
    let nextPruneAt = 0;
    let progress = 0;

    const report = (cause: Cause.Cause<unknown>, run?: RunRecord) =>
      Effect.sync(() => options.onError?.(cause, run));

    const pool = new ActivationPool(options.concurrency, (run) =>
      activateRun({ store, prepare: options.prepare, stopped: () => stopped, report }, run).pipe(
        Effect.tap((advanced) =>
          advanced
            ? Effect.sync(() => {
                progress++;
                Queue.offerUnsafe(inbox, undefined);
              })
            : Effect.void,
        ),
      ),
    );

    const schedules: ScheduleFiringOptions = {
      store,
      definitionFor: options.definitionFor,
      stopped: () => stopped,
      report,
    };

    yield* subscribeStore(store, (events) => {
      if (
        events.some((event) =>
          event.entity === "run"
            ? event.kind === "woken" ||
              (event.kind === "created" && event.record.status === "queued")
            : event.entity === "schedule" && event.kind === "saved",
        )
      ) {
        Queue.offerUnsafe(inbox, undefined);
      }
    });

    const admitDue = Effect.gen(function* () {
      if (stopped) {
        return 0;
      }

      const now = yield* clockIso;
      const time = Date.parse(now);

      if (time >= nextPruneAt) {
        yield* store.pruneEvents(now);
        nextPruneAt = time + PRUNE_INTERVAL_MS;
      }

      const fired = yield* fireDueSchedules(schedules, now);

      yield* store.recoverPauses();

      // The pool starts at most `concurrency` runs and skips those it already holds, so the first
      // `concurrency` due runs always include every run it can start this pass.
      for (const run of yield* store.dueRuns(now, options.concurrency)) {
        yield* pool.start(run);
      }

      return fired;
    });

    const wait = (milliseconds: number) =>
      Effect.raceFirst(Queue.take(inbox), Effect.sleep(milliseconds));

    const waitDuration = (minimum: number) =>
      Effect.gen(function* () {
        const runAt = yield* store.nextWakeAt();
        const scheduleAt = yield* store.nextScheduleAt();
        const now = yield* Clock.currentTimeMillis;

        // A failed activation frees its slot without waking the loop, because a wake would re-admit
        // the failing run at once. While work is active, polling at the backoff fills freed slots.
        const ceiling = pool.active > 0 && minimum > 0 ? minimum : IDLE_POLL_MS;
        const runDelay = runAt === undefined ? ceiling : Math.min(ceiling, Date.parse(runAt) - now);

        const scheduleDelay =
          scheduleAt === undefined ? ceiling : Math.max(0, Date.parse(scheduleAt) - now);

        return Math.min(Math.max(minimum, runDelay), scheduleDelay);
      });

    const loop = Effect.gen(function* () {
      let backoff = MIN_BACKOFF_MS;

      while (!stopped) {
        yield* Effect.gen(function* () {
          const fired = yield* lock
            .withPermit(admitDue)
            .pipe(Effect.provideService(Scope.Scope, workerScope));

          const advanced = fired + progress;
          progress = 0;

          if (!stopped) {
            yield* wait(yield* waitDuration(advanced > 0 ? 0 : backoff));
          }

          backoff = advanced > 0 ? MIN_BACKOFF_MS : Math.min(MAX_BACKOFF_MS, backoff * 2);
        }).pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterrupts(cause)
              ? Effect.failCause(cause)
              : report(cause).pipe(Effect.andThen(stopped ? Effect.void : wait(MAX_BACKOFF_MS))),
          ),
        );
      }
    });

    let running: Deferred.Deferred<void> | undefined;

    const run = Effect.suspend(() => {
      if (running) {
        return Deferred.await(running);
      }

      if (stopped) {
        return Effect.void;
      }

      const done = Deferred.makeUnsafe<void>();
      running = done;

      return loop.pipe(Effect.ensuring(Deferred.succeed(done, undefined)));
    });

    const stop = Effect.gen(function* () {
      stopped = true;
      yield* wake;
      yield* lock.withPermit(Effect.void);
      yield* pool.drain();

      if (running) {
        yield* Deferred.await(running);
      }
    });

    // Workers and the loop finish before the subscription and storage close with this scope.
    yield* Effect.addFinalizer(() => Effect.orDie(stop));

    return { run, wake, stop };
  });
