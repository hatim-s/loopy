import { expect, test } from "bun:test";
import {
  type Executor,
  LeaseReleaseFailed,
  LeaseReleaseUnknown,
  OwnershipError,
  StorageError,
} from "@loopy/core";
import { loopy, parallel } from "@loopy/sdk";
import { Cause, Deferred, Effect, Exit, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { FakeExecutor, newRun } from "../../core/_tests_/fixtures/run";
import { ActivationWorkCleanupFailed, activate, DriverCleanupFailed } from "../src/host";
import { withBundles } from "./fixtures/compiled";
import { policySuccess, policyWork, whenNode } from "./fixtures/host-policy";
import { runWithClock } from "./fixtures/service-runtime";
import { LostLeaseStore, MemorySqlStore, StalledReleaseStore } from "./fixtures/stores";

function graph(wide = false) {
  return withBundles(
    loopy("test", {
      input: {},
      run: () => (wide ? parallel({ first: policyWork, second: policyWork }) : policyWork()),
    }),
  );
}

function failureOf<T extends Error>(
  exit: Exit.Exit<unknown, unknown>,
  type: abstract new (...args: never[]) => T,
) {
  if (Exit.isFailure(exit)) {
    for (const reason of exit.cause.reasons) {
      if (Cause.isFailReason(reason) && reason.error instanceof type) {
        return reason.error;
      }
    }
  }

  throw new Error(`Expected ${type.name} in exit.`);
}

const unavailable = (operation: string) =>
  new StorageError({ operation, reason: "unavailable", cause: new Error(operation) });

for (const primary of ["read", "graph", "interrupt"] as const) {
  test(`release failure preserves full ${primary} exit`, async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();

        class BrokenStore extends MemorySqlStore {
          override getNodeRuns(id: string) {
            return primary === "read" ? Effect.fail(unavailable("read")) : super.getNodeRuns(id);
          }
          override release() {
            return Effect.fail(unavailable("release"));
          }
        }

        const store = new BrokenStore();
        yield* store.createRun(newRun());

        const executor: Executor = {
          lookup: () => Effect.succeed({ kind: "none" }),
          execute: () =>
            primary === "interrupt"
              ? Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never))
              : Effect.succeed({
                  kind: "failed",
                  error: { code: "protocol", message: "Invalid protocol" },
                  exitCode: null,
                  logs: [],
                }),
        };

        const task = activate({ store, executor, graph: graph(), runId: "run" });

        const fiber = yield* Effect.forkChild(task);

        if (primary === "interrupt") {
          yield* Deferred.await(started);
          yield* Fiber.interrupt(fiber);
        }

        const error = failureOf(yield* Fiber.await(fiber), LeaseReleaseFailed);

        if (primary === "graph") {
          expect(Exit.isSuccess(error.primary) && error.primary.value).toEqual({
            status: "failed",
            error: "Invalid protocol",
          });
        } else {
          expect(Exit.isFailure(error.primary)).toBe(true);
        }

        if (primary === "interrupt" && Exit.isFailure(error.primary)) {
          expect(Cause.hasInterrupts(error.primary.cause)).toBe(true);
        }
      }),
    );
  });
}

test("ownership loss interrupts and joins work before fenced release", async () => {
  await runWithClock(
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const events: string[] = [];

      class LostStore extends LostLeaseStore {
        override release(id: string, token: string) {
          return Effect.sync(() => {
            events.push("release");
          }).pipe(Effect.andThen(super.release(id, token)));
        }
      }

      const store = new LostStore({ leaseMs: 1000 });
      yield* store.createRun(newRun());

      const executor: Executor = {
        lookup: () => Effect.succeed({ kind: "none" }),
        execute: () =>
          Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.ensuring(
              Effect.sync(() => {
                events.push("stopped");
              }),
            ),
          ),
      };

      const fiber = yield* Effect.forkChild(
        activate({ store, executor, graph: graph(), runId: "run" }),
      );

      yield* Deferred.await(started);
      yield* TestClock.adjust(250);
      expect(failureOf(yield* Fiber.await(fiber), OwnershipError).runId).toBe("run");
      expect(events).toEqual(["stopped", "release"]);
      expect((yield* store.getRun("run"))?.owner).toBeUndefined();
      expect((yield* store.getNodeRuns("run"))[0]).toMatchObject({ status: "running", attempt: 1 });
    }),
  );
});

test("consuming first completion never interrupts its sibling", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const gate = yield* Deferred.make<void>();
      let executions = 0;
      let stopped = false;

      const store = new MemorySqlStore();
      const waiting = whenNode(store, "succeeded");
      yield* store.createRun(newRun());

      const executor: Executor = {
        lookup: () => Effect.succeed({ kind: "none" }),
        execute: () =>
          Effect.suspend(() => {
            executions++;

            return executions === 1
              ? Effect.succeed(policySuccess)
              : Deferred.await(gate).pipe(
                  Effect.as(policySuccess),
                  Effect.ensuring(
                    Effect.sync(() => {
                      stopped = true;
                    }),
                  ),
                );
          }),
      };

      const fiber = yield* Effect.forkChild(
        activate({ store, executor, graph: graph(true), runId: "run" }),
      );

      yield* waiting;
      expect(stopped).toBe(false);
      yield* Deferred.succeed(gate, undefined);
      expect(yield* Fiber.join(fiber)).toMatchObject({ status: "succeeded" });
      expect(executions).toBe(2);
    }),
  );
});

test("apply failure never dispatches uncommitted work and releases the lease", async () => {
  class BrokenStore extends MemorySqlStore {
    override apply() {
      return Effect.fail(unavailable("apply"));
    }
  }

  const store = new BrokenStore();
  const executor = new FakeExecutor();
  await Effect.runPromise(store.createRun(newRun()));

  const exit = await Effect.runPromiseExit(
    activate({ store, executor, graph: graph(), runId: "run" }),
  );

  expect(Exit.isFailure(exit)).toBe(true);
  expect(executor.calls).toHaveLength(0);
  expect((await Effect.runPromise(store.getRun("run")))?.owner).toBeUndefined();
});

test("a stalled release reports unknown completion and retains the graph exit", async () => {
  await runWithClock(
    Effect.gen(function* () {
      const releasing = yield* Deferred.make<void>();

      const store = new StalledReleaseStore(releasing);
      yield* store.createRun(newRun());
      const executor = new FakeExecutor();
      executor.result = policySuccess;

      const fiber = yield* Effect.forkChild(
        activate({ store, executor, graph: graph(), runId: "run" }),
      );

      yield* Deferred.await(releasing);
      yield* TestClock.adjust(5000);
      const unknown = failureOf(yield* Fiber.await(fiber), LeaseReleaseUnknown);
      expect(Exit.isSuccess(unknown.primary) && unknown.primary.value).toEqual({
        status: "succeeded",
        output: 42,
      });
      expect((yield* store.getRun("run"))?.status).toBe("succeeded");
    }),
  );
});

test("interruption while awaiting a started receipt never business-cancels the run", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const observed = yield* Deferred.make<void>();
      const store = new MemorySqlStore();
      yield* store.createRun(newRun());

      const executor: Executor = {
        lookup: () => Effect.succeed({ kind: "started" as const }),
        execute: () => Deferred.succeed(observed, undefined).pipe(Effect.andThen(Effect.never)),
      };

      const fiber = yield* Effect.forkChild(
        activate({ store, executor, graph: graph(), runId: "run" }),
      );

      yield* Deferred.await(observed);
      yield* Fiber.interrupt(fiber);
      expect((yield* store.getRun("run"))?.status).toBe("suspended");
      expect((yield* store.getNodeRuns("run"))[0]).toMatchObject({ status: "running", attempt: 1 });
    }),
  );
});

for (const primary of ["ownership", "root"] as const) {
  test(`${primary} interruption retains an executor cleanup defect after the inbox consumer stops`, async () => {
    await runWithClock(
      Effect.gen(function* () {
        const entered = yield* Deferred.make<void>();
        const defect = new Error("executor cleanup defect");

        const store = new LostLeaseStore({ leaseMs: 1000 });

        const executor: Executor = {
          lookup: () => Effect.succeed({ kind: "none" }),
          execute: () =>
            Deferred.succeed(entered, undefined).pipe(
              Effect.andThen(Effect.never),
              Effect.ensuring(Effect.die(defect)),
            ),
        };

        yield* store.createRun(newRun());

        const fiber = yield* Effect.forkChild(
          activate({ store, executor, graph: graph(), runId: "run" }),
        );

        yield* Deferred.await(entered);

        if (primary === "ownership") {
          yield* TestClock.adjust(250);
        } else {
          yield* Fiber.interrupt(fiber);
        }

        const driver = failureOf(yield* Fiber.await(fiber), DriverCleanupFailed);
        const work = failureOf(driver.driver, ActivationWorkCleanupFailed);
        expect(
          work.attempts.some(
            (attempt) =>
              Exit.isFailure(attempt) &&
              attempt.cause.reasons.some(
                (reason) => Cause.isDieReason(reason) && reason.defect === defect,
              ),
          ),
        ).toBe(true);
        expect((yield* store.getRun("run"))?.owner).toBeUndefined();
      }),
    );
  });
}
