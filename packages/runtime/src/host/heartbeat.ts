import { OwnershipError, StorageError, type Store } from "@loopy/core";
import { Cause, Clock, Data, Effect, Exit, Fiber } from "effect";
import { causeOnlyInstanceOf } from "./helpers";

export class DriverCleanupFailed extends Data.TaggedError("DriverCleanupFailed")<{
  runId: string;
  primary: Exit.Exit<unknown, unknown>;
  driver: Exit.Exit<unknown, unknown>;
}> {}

type HeartbeatStore = Pick<Store, "heartbeat" | "leaseMs">;

const renew = Effect.fnUntraced(function* (store: HeartbeatStore, runId: string, token: string) {
  // Several renewals fit in one lease, so one failed write need not interrupt a healthy worker.
  const interval = Math.max(1, Math.floor(store.leaseMs / 4));
  let renewedAt = yield* Clock.currentTimeMillis;

  while (true) {
    yield* Effect.sleep(interval);
    const beat = yield* Effect.exit(store.heartbeat(runId, token));

    if (Exit.isFailure(beat)) {
      if (
        !causeOnlyInstanceOf(beat.cause, StorageError) ||
        (yield* Clock.currentTimeMillis) - renewedAt >= store.leaseMs
      ) {
        return yield* Effect.failCause(beat.cause);
      }

      continue;
    }

    if (!beat.value) {
      return yield* Effect.fail(new OwnershipError(runId));
    }

    renewedAt = yield* Clock.currentTimeMillis;
  }
});

export function withHeartbeat<A, E, R>(
  store: HeartbeatStore,
  runId: string,
  token: string,
  work: Effect.Effect<A, E, R>,
) {
  return Effect.scoped(
    Effect.gen(function* () {
      const heartbeat = yield* Effect.forkScoped(renew(store, runId, token));
      let observedDriver = false;

      const start = work.pipe(Effect.interruptible, Effect.forkScoped);

      const awaitDriver = Effect.fnUntraced(function* (driver: Fiber.Fiber<A, E>) {
        const winner = yield* Effect.raceFirst(
          Effect.map(Fiber.await(driver), (exit) => ({ driver: true, exit })),
          Effect.map(Fiber.await(heartbeat), (exit) => ({ driver: false, exit })),
        );

        observedDriver = winner.driver;

        return yield* winner.exit;
      });

      return yield* Effect.acquireUseRelease(start, awaitDriver, (driver, primary) => {
        if (observedDriver) {
          return Effect.void;
        }

        // Keep renewing through cleanup and preserve failures from both fibers.
        return Fiber.interrupt(driver).pipe(
          Effect.andThen(Fiber.await(driver)),
          Effect.flatMap((stopped) =>
            Exit.isFailure(stopped) && !Cause.hasInterruptsOnly(stopped.cause)
              ? Effect.fail(new DriverCleanupFailed({ runId, primary, driver: stopped }))
              : Effect.void,
          ),
        );
      });
    }),
  );
}
