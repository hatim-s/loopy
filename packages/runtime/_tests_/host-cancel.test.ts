import { expect, test } from "bun:test";
import { decodeBoundary, nodeIdSchema } from "@loopy/contract";
import { type Executor, isCancelRequest } from "@loopy/core";
import { code, loopy } from "@loopy/sdk";
import { Deferred, Effect, Fiber } from "effect";
import { newRun } from "../../core/_tests_/fixtures/run";
import { activate } from "../src/host";
import { activateRun, PreparationError } from "../src/host/daemon-activation";
import { withBundles } from "./fixtures/compiled";
import { policySuccess, policyWork } from "./fixtures/host-policy";
import { MemorySqlStore } from "./fixtures/stores";
import { onCleanup } from "./fixtures/test-scope";

function twoSteps() {
  const graph = loopy("cancel-boundary", {
    input: {},
    run: () => {
      code("first", { in: {}, out: { kind: "value", type: "number" }, module: "./work.ts" });

      return policyWork();
    },
  });

  withBundles(graph);

  return graph;
}

test("a cancel that lands while a turn commits keeps the settlement and starts nothing new", async () => {
  let starts = 0;

  // Requests the cancel after the host read the run as running, inside the turn's own commit.
  class CancellingStore extends MemorySqlStore {
    override apply(batch: Parameters<MemorySqlStore["apply"]>[0]) {
      const apply = super.apply(batch);

      return Effect.gen({ self: this }, function* () {
        if (
          !batch.cancelling &&
          batch.effects.some(
            (effect) => effect.kind === "write_log" && effect.log.message === "success",
          )
        ) {
          yield* this.requestCancel(batch.runId);
        }

        return yield* apply;
      });
    }
  }

  const store = new CancellingStore();
  onCleanup(() => Effect.runPromise(store.close()));
  const graph = twoSteps();

  const executor: Executor = {
    lookup: () => Effect.succeed({ kind: "none" }),
    execute: () =>
      Effect.sync(() => {
        starts++;

        return policySuccess;
      }),
  };

  await Effect.runPromise(
    Effect.gen(function* () {
      yield* store.createRun(newRun());
      expect(yield* activate({ store, executor, graph, runId: "run" })).toEqual({
        status: "cancelled",
      });
      expect(starts).toBe(1);
      expect((yield* store.getNodeRuns("run")).map((node) => node.status)).toEqual([
        "succeeded",
        "cancelled",
      ]);
      expect((yield* store.getLogs("run")).map((log) => log.message)).toEqual(["success"]);
    }),
  );
});

test("cancel aborts the running attempt with a cancel request and records it uncertain", async () => {
  const store = new MemorySqlStore();
  onCleanup(() => Effect.runPromise(store.close()));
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
  // Requests the cancel once, inside the next turn's commit, after the host read the run.
  class FenceStore extends MemorySqlStore {
    armed = false;

    override apply(batch: Parameters<MemorySqlStore["apply"]>[0]) {
      const apply = super.apply(batch);

      return Effect.gen({ self: this }, function* () {
        if (this.armed && !batch.cancelling) {
          this.armed = false;
          yield* this.requestCancel(batch.runId);
        }

        return yield* apply;
      });
    }
  }

  const store = new FenceStore();
  onCleanup(() => Effect.runPromise(store.close()));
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

      store.armed = true;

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
  onCleanup(() => Effect.runPromise(store.close()));

  await Effect.runPromise(
    Effect.gen(function* () {
      yield* store.createRun(newRun());
      const claimed = yield* store.claim("run", "old");
      yield* store.apply({
        runId: "run",
        token: "old",
        effects: [
          {
            kind: "write_node_run",
            nodeRun: {
              key: { runId: "run", nodeId: decodeBoundary(nodeIdSchema)("0:work"), scope: [] },
              status: "running",
              attempt: 1,
              maxAttempts: 1,
              startedAt: claimed.createdAt,
              receipt: "none",
            },
          },
        ],
      });
      yield* store.release("run", "old");
      expect(yield* store.requestCancel("run")).toEqual({ kind: "cancelling" });

      const advanced = yield* activateRun(
        {
          store,
          prepare: () => Effect.fail(new PreparationError({ cause: new Error("Graph missing.") })),
          stopping: Deferred.makeUnsafe<void>(),
          report: () => Effect.void,
        },
        (yield* store.getRun("run"))!,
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
