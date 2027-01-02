import { expect, test } from "bun:test";
import { type Executor, LeaseReleaseUnknown, OwnershipError, StorageError } from "@loopy/core";
import { loopy, sh } from "@loopy/sdk";
import { Cause, Deferred, Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { newRun } from "../../core/_tests_/fixtures/run";
import { DriverCleanupFailed, PreparationError, ScheduleDefinitionError } from "../src/host";
import { countPasses, daemonFor, nextPass, runWithClock } from "./fixtures/service-runtime";
import { LostLeaseStore, MemorySqlStore, StalledReleaseStore } from "./fixtures/stores";
import { eventually } from "./fixtures/wait";

const graph = loopy("test", { input: {}, run: () => sh(["true"]) });

const empty = loopy("test", { input: {}, run: () => 42 });

const base = Date.parse(newRun().createdAt);

function schedule(slug = "test") {
  return {
    workspace: "/workspace",
    slug,
    cron: "* * * * *",
    tz: "UTC",
    input: {},
    enabled: true,
    nextFireAt: newRun().createdAt,
  };
}

test("a held activation leaves background schedule and run admission live", async () => {
  await runWithClock(
    Effect.gen(function* () {
      yield* TestClock.setTime(base);
      const held = yield* Deferred.make<void>();
      const entered = yield* Deferred.make<void>();
      const store = new MemorySqlStore();

      const executor: Executor = {
        lookup: () => Effect.succeed({ kind: "none" }),
        execute: (key) =>
          (key.runId === "held"
            ? Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(held)))
            : Effect.void
          ).pipe(
            Effect.as({
              kind: "succeeded",
              output: { stdout: "", stderr: "", exitCode: 0 },
              logs: [],
            }),
          ),
      };

      const daemon = yield* daemonFor(store, graph, {
        concurrency: 2,
        executor,
      });

      yield* store.createRun({ ...newRun(), id: "held" });
      const running = yield* Effect.forkChild(daemon.run);
      yield* Deferred.await(entered);
      yield* store.putSchedule(schedule());
      yield* store.createRun({ ...newRun(), id: "new" });
      const duplicate = yield* Effect.forkChild(daemon.run);
      yield* eventually(
        "the scheduled and newly queued runs to finish while the first run is held",
        Effect.map(
          store.queryRuns({ status: "succeeded", limit: 200, now: newRun().createdAt }),
          (runs) => runs.length === 2,
        ),
      );
      expect((yield* store.getRun("held"))?.status).toBe("running");
      expect((yield* store.listSchedules())[0]?.nextFireAt).toBe(
        new Date(base + 60_000).toISOString(),
      );
      yield* Deferred.succeed(held, undefined);
      yield* daemon.stop;
      yield* Fiber.join(running);
      yield* Fiber.join(duplicate);
    }),
  );
});

test("preparation cleanup deadline unblocks stop and retains the original failure", async () => {
  await runWithClock(
    Effect.gen(function* () {
      const releasing = yield* Deferred.make<void>();
      const errors: Cause.Cause<unknown>[] = [];

      const store = new StalledReleaseStore(releasing);
      const preparation = new PreparationError({ cause: new Error("Missing revision") });

      const daemon = yield* daemonFor(store, graph, {
        prepare: () => Effect.fail(preparation),
        onError: (cause) => {
          errors.push(cause);
        },
      });

      yield* store.createRun(newRun());
      const running = yield* Effect.forkChild(daemon.run);
      yield* Deferred.await(releasing);
      const stop = yield* Effect.forkChild(daemon.stop);
      yield* TestClock.adjust(5000);
      yield* Fiber.join(stop);
      yield* Fiber.join(running);

      const reported = errors.flatMap((cause) =>
        cause.reasons.filter(Cause.isFailReason).map((reason) => reason.error),
      );

      const diagnostic = reported.find((error) => error instanceof LeaseReleaseUnknown);

      expect(diagnostic).toBeInstanceOf(LeaseReleaseUnknown);
      expect(diagnostic?.primary._tag).toBe("Success");
      expect(reported).toContain(preparation);
      expect(yield* store.getRun("run")).toMatchObject({ error: "Missing revision" });
    }),
  );
});

for (const failure of ["schedule", "scan"] as const) {
  test(`${failure} failure sleeps with capped backoff instead of spinning`, async () => {
    await runWithClock(
      Effect.gen(function* () {
        yield* TestClock.setTime(base);
        let scans = 0;
        let errors = 0;

        class CountingStore extends MemorySqlStore {
          override dueRuns(at: string, limit: number) {
            scans++;

            return failure === "scan"
              ? Effect.fail(
                  new StorageError({
                    operation: "dueRuns",
                    reason: "unavailable",
                    cause: "fixture",
                  }),
                )
              : super.dueRuns(at, limit);
          }
        }

        const store = new CountingStore();

        if (failure === "schedule") {
          yield* store.putSchedule(schedule());
        }

        const daemon = yield* daemonFor(store, empty, {
          definitionFor: () => Effect.fail(new ScheduleDefinitionError({ cause: "fixture" })),
          onError: () => {
            errors++;
          },
        });

        const running = yield* Effect.forkChild(daemon.run);
        yield* TestClock.adjust(0);
        expect(scans).toBe(1);
        // A failed schedule waits for its persisted retry deadline, which matches the idle poll.
        const intervals = [5000, 5000, 5000];

        for (const [index, delay] of intervals.entries()) {
          yield* TestClock.adjust(delay - 1);
          expect(scans).toBe(index + 1);
          yield* TestClock.adjust(1);
          expect(scans).toBe(index + 2);
        }

        expect(errors).toBe(scans);
        yield* daemon.stop;
        yield* Fiber.join(running);
      }),
    );
  });
}

test("claim contention is silent while another queued run completes", async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        class ContendedStore extends MemorySqlStore {
          override claim(id: string, token: string) {
            return id === "run" ? Effect.fail(new OwnershipError(id)) : super.claim(id, token);
          }
        }

        const store = new ContendedStore();
        const passes = countPasses(store);
        const errors: Cause.Cause<unknown>[] = [];

        const daemon = yield* daemonFor(store, empty, {
          concurrency: 2,
          onError: (cause) => {
            errors.push(cause);
          },
        });

        yield* store.createRun(newRun());
        yield* store.createRun({ ...newRun(), id: "second" });
        yield* Effect.forkScoped(daemon.run);
        yield* eventually(
          "the second run to succeed",
          Effect.map(store.getRun("second"), (run) => run?.status === "succeeded"),
        );
        yield* nextPass(daemon, passes);
        expect((yield* store.getRun("run"))?.status).toBe("queued");
        expect(errors).toEqual([]);
      }),
    ),
  );
});

test("stop waits for an in-flight scan and prevents another scan", async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const entered = yield* Deferred.make<void>();
        const gate = yield* Deferred.make<void>();
        let scans = 0;
        const store = new MemorySqlStore();
        const dueRuns = store.dueRuns.bind(store);
        store.dueRuns = (at, limit) => {
          scans++;

          return Deferred.succeed(entered, undefined).pipe(
            Effect.andThen(Deferred.await(gate)),
            Effect.andThen(dueRuns(at, limit)),
          );
        };

        const daemon = yield* daemonFor(store, empty);

        const active = yield* Effect.forkChild(daemon.run);
        yield* Deferred.await(entered);

        const stop = yield* Effect.forkChild(daemon.stop);
        yield* Effect.yieldNow;
        expect(stop.pollUnsafe()).toBeUndefined();
        yield* Deferred.succeed(gate, undefined);
        yield* Fiber.join(stop);
        yield* Fiber.join(active);
        expect(scans).toBe(1);
        yield* daemon.run;
        expect(scans).toBe(1);
      }),
    ),
  );
});

test("schedule mutation wakes the loop without repeated scans before its deadline", async () => {
  await runWithClock(
    Effect.gen(function* () {
      yield* TestClock.setTime(base);
      const store = new MemorySqlStore();
      const scans = countPasses(store);

      const daemon = yield* daemonFor(store, empty);

      const running = yield* Effect.forkChild(daemon.run);
      yield* TestClock.adjust(0);
      expect(scans()).toBe(1);
      yield* store.putSchedule({
        ...schedule(),
        nextFireAt: new Date(base + 1500).toISOString(),
      });
      yield* TestClock.adjust(0);
      expect(scans()).toBe(2);
      yield* TestClock.adjust(1499);
      expect(scans()).toBe(2);
      yield* TestClock.adjust(1);
      expect(scans()).toBeGreaterThanOrEqual(3);
      expect(scans()).toBeLessThanOrEqual(5);
      const afterProgress = scans();
      yield* TestClock.adjust(999);
      expect(scans()).toBe(afterProgress);
      yield* daemon.stop;
      yield* Fiber.join(running);
    }),
  );
});

test("unrelated terminal run events leave idle sleep intact", async () => {
  await runWithClock(
    Effect.gen(function* () {
      const store = new MemorySqlStore();
      const scans = countPasses(store);

      const daemon = yield* daemonFor(store, empty);

      const running = yield* Effect.forkChild(daemon.run);
      yield* TestClock.adjust(0);
      yield* store.createRun({ ...newRun(), status: "succeeded", output: null });
      yield* TestClock.adjust(4999);
      expect(scans()).toBe(1);
      yield* TestClock.adjust(1);
      expect(scans()).toBe(2);
      yield* daemon.stop;
      yield* Fiber.join(running);
    }),
  );
});

test("ownership loss reports activation unsubscribe defects instead of suppressing them as contention", async () => {
  await runWithClock(
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const defect = new Error("activation unsubscribe cleanup defect");
      const errors: Cause.Cause<unknown>[] = [];

      class LosingStore extends LostLeaseStore {
        override subscribeWake(runId: string | null, wake: () => void) {
          const unsubscribe = super.subscribeWake(runId, wake);

          return () => {
            unsubscribe();

            if (runId !== null) {
              throw defect;
            }
          };
        }
      }

      const store = new LosingStore({ leaseMs: 1000 });

      const executor: Executor = {
        lookup: () => Effect.succeed({ kind: "none" }),
        execute: () => Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never)),
      };

      const daemon = yield* daemonFor(store, graph, {
        executor,
        onError: (cause) => {
          errors.push(cause);
        },
      });

      yield* store.createRun(newRun());
      yield* Effect.forkScoped(daemon.run);
      yield* Deferred.await(entered);
      yield* TestClock.adjust(250);
      yield* eventually(
        "a reported error",
        Effect.sync(() => errors.length > 0),
      );
      expect(errors).toHaveLength(1);

      const cleanup = errors
        .flatMap((cause) => cause.reasons.filter(Cause.isFailReason).map((reason) => reason.error))
        .find((error) => error instanceof DriverCleanupFailed);

      expect(cleanup).toBeInstanceOf(DriverCleanupFailed);

      if (!(cleanup instanceof DriverCleanupFailed)) {
        throw new Error("Missing driver cleanup diagnostic");
      }

      expect(
        cleanup.driver._tag === "Failure" &&
          cleanup.driver.cause.reasons.some(
            (reason) => Cause.isDieReason(reason) && reason.defect === defect,
          ),
      ).toBe(true);
      expect(
        cleanup.primary._tag === "Failure" &&
          cleanup.primary.cause.reasons.some(
            (reason) => Cause.isFailReason(reason) && reason.error instanceof OwnershipError,
          ),
      ).toBe(true);
      expect((yield* store.getRun("run"))?.owner).toBeUndefined();
    }),
  );
});

test("mixed preparation/interruption Cause never persists a business failure", async () => {
  await runWithClock(
    Effect.gen(function* () {
      const preparation = new PreparationError({ cause: new Error("prepare interrupted") });
      const cause = Cause.combine(Cause.fail(preparation), Cause.interrupt(123));
      const store = new MemorySqlStore();
      const errors: Cause.Cause<unknown>[] = [];

      const daemon = yield* daemonFor(store, graph, {
        prepare: () => Effect.failCause(cause),
        onError: (cause) => {
          errors.push(cause);
        },
      });

      yield* store.createRun(newRun());
      yield* Effect.forkScoped(daemon.run);
      // TestClock holds the loop in its backoff after this single admission.
      yield* eventually(
        "a reported error",
        Effect.sync(() => errors.length > 0),
      );
      expect(errors).toHaveLength(1);
      expect(errors.every((cause) => Cause.hasInterrupts(cause))).toBe(true);
      expect((yield* store.getRun("run"))?.status).toBe("queued");
      expect((yield* store.getRun("run"))?.owner).toBeUndefined();
    }),
  );
});
