import { expect, test } from "bun:test";
import { join } from "node:path";
import { type Executor, isCancelRequest } from "@loopy/core";
import { finally_, log, loopy, sh } from "@loopy/sdk";
import { Deferred, Effect, Fiber } from "effect";
import { FakeExecutor, newRun } from "../../core/_tests_/fixtures/run";
import { activate } from "../src/host";
import { activateRun, PreparationError } from "../src/host/daemon-activation";
import { withBundles } from "./fixtures/compiled";
import { fenceTurn, policySuccess, policyWork, twoSteps } from "./fixtures/host-policy";
import { qualityTestRoot } from "./fixtures/quality-test-root";
import { MemorySqlStore, openTestStore } from "./fixtures/stores";

test("a cancel that lands while a turn commits keeps the settlement and starts nothing new", async () => {
  const store = new MemorySqlStore();
  fenceTurn(store, store.requestCancel("run"), "completion");
  const graph = twoSteps();
  const executor = new FakeExecutor();
  executor.result = policySuccess;

  await Effect.runPromise(
    Effect.gen(function* () {
      yield* store.createRun(newRun());
      expect(yield* activate({ store, executor, graph, runId: "run" })).toEqual({
        status: "cancelled",
      });
      expect(executor.calls).toHaveLength(1);
      expect((yield* store.getNodeRuns("run")).map((node) => node.status)).toEqual([
        "succeeded",
        "cancelled",
      ]);
      expect((yield* store.getLogs("run")).map((log) => log.message)).toEqual(["success"]);
    }),
  );
});

test("a cancellation from another connection fences the next dispatch and runs cleanup once", async () => {
  const file = join(qualityTestRoot("cancel-race"), "runs.sqlite");
  const store = openTestStore(file);
  const sender = openTestStore(file);

  const graph = withBundles(
    loopy("race", {
      input: {},
      run: () =>
        finally_(
          () => {
            policyWork();

            return sh(["true"]);
          },
          () => log("cleanup"),
        ),
    }),
  );

  const executor: Executor = {
    lookup: () => Effect.succeed({ kind: "none" }),
    execute: (...[, , spec]) =>
      spec.kind === "command"
        ? Effect.die(new Error("Dispatched work after cancellation"))
        : sender.requestCancel("run").pipe(Effect.as(policySuccess), Effect.orDie),
  };

  await Effect.runPromise(store.createRun(newRun()));
  expect(await Effect.runPromise(activate({ store, executor, graph, runId: "run" }))).toEqual({
    status: "cancelled",
  });
  const logs = await Effect.runPromise(store.getLogs("run"));
  expect(logs.map((log) => log.message)).toEqual(["success", "cleanup"]);
});

test("cancel aborts the running attempt with a cancel request and records it uncertain", async () => {
  const store = new MemorySqlStore();
  const graph = twoSteps();
  const started = Deferred.makeUnsafe<void>();
  const signals: boolean[] = [];

  // Stands in for a worker that was killed after it claimed its receipt.
  const executor: Executor = {
    lookup: () => Effect.succeed({ kind: "none" }),
    execute: (...args) =>
      Effect.gen(function* () {
        const signal = args[3];
        yield* Deferred.succeed(started, undefined);
        yield* Effect.callback<void>((resume) => {
          signal.addEventListener("abort", () => resume(Effect.void), { once: true });
        });
        signals.push(isCancelRequest(signal));

        return {
          kind: "failed",
          error: { code: "uncertain", message: "Cancelled while running." },
          exitCode: null,
          logs: [],
        } as const;
      }),
  };

  await Effect.runPromise(
    Effect.gen(function* () {
      yield* store.createRun(newRun());
      const run = yield* Effect.forkChild(activate({ store, executor, graph, runId: "run" }));
      yield* Deferred.await(started);
      expect(yield* store.requestCancel("run")).toEqual({ kind: "cancelling" });
      expect(yield* Fiber.join(run)).toEqual({ status: "cancelled" });
      expect(signals).toEqual([true]);

      // The sequence ends at the cancelled step, so the next step is never written.
      expect(yield* store.getNodeRuns("run")).toMatchObject([
        { status: "cancelled", error: { code: "uncertain" } },
      ]);
      expect(yield* store.dashboardSnapshot("run")).toMatchObject({
        run: { status: "cancelled" },
        hasUncertainExecutions: true,
      });
    }),
  );
});

test("a cancel that fences a reclaimed run's first turn still reconciles its running attempt", async () => {
  const store = new MemorySqlStore();
  const graph = twoSteps();
  const started = Deferred.makeUnsafe<void>();
  const cancels: boolean[] = [];

  const lost: Executor = {
    lookup: () => Effect.succeed({ kind: "none" }),
    execute: () => Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
  };

  const next: Executor = {
    lookup: () => Effect.succeed({ kind: "none" }),
    execute: (...args) =>
      Effect.sync(() => {
        cancels.push(isCancelRequest(args[3]));

        return {
          kind: "failed",
          error: { code: "cancelled", message: "Cancelled before the step started." },
          exitCode: null,
          logs: [],
        } as const;
      }),
  };

  await Effect.runPromise(
    Effect.gen(function* () {
      yield* store.createRun(newRun());

      // The first host loses the run with its attempt persisted as running.
      const first = yield* Effect.forkChild(
        activate({ store, executor: lost, graph, runId: "run" }),
      );

      yield* Deferred.await(started);
      yield* Fiber.interrupt(first);

      fenceTurn(store, store.requestCancel("run"), "next");

      const outcome = yield* activate({ store, executor: next, graph, runId: "run" }).pipe(
        Effect.timeout(5000),
      );

      expect(outcome).toEqual({ status: "cancelled" });
      expect(cancels).toEqual([true]);
    }),
  );
});

test("a cancelling run whose graph cannot be prepared fails instead of staying due", async () => {
  const store = new MemorySqlStore();

  await Effect.runPromise(
    Effect.gen(function* () {
      const run = { ...newRun(), status: "cancelling" } as const;
      yield* store.createRun(run);

      const advanced = yield* activateRun(
        {
          store,
          prepare: () => Effect.fail(new PreparationError({ cause: new Error("Graph missing.") })),
          stopping: Deferred.makeUnsafe<void>(),
          report: () => Effect.void,
        },
        run,
      );

      expect(advanced).toBe(true);
      expect(yield* store.getRun("run")).toMatchObject({
        status: "failed",
        error: "Graph missing.",
      });
      expect(yield* store.dueRuns(new Date().toISOString(), 10)).toEqual([]);
    }),
  );
});
