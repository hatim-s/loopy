import { expect, spyOn, test } from "bun:test";
import type { Executor } from "@loopy/core";
import { code, loopy } from "@loopy/sdk";
import { Deferred, Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { newRun } from "../../core/_tests_/fixtures/run";
import { activate } from "../src/host";
import { withBundles } from "./fixtures/compiled";
import { policyRetry, policySuccess, policyWork, RetryGateStore } from "./fixtures/host-policy";
import { MemorySqlStore } from "./fixtures/stores";
import { onCleanup } from "./fixtures/test-scope";

test("pause wins between a completed attempt and the next dispatch", async () => {
  let starts = 0;

  class PausingStore extends MemorySqlStore {
    override apply(batch: Parameters<MemorySqlStore["apply"]>[0]) {
      const apply = super.apply(batch);

      return Effect.gen({ self: this }, function* () {
        if (
          batch.effects.some(
            (effect) => effect.kind === "write_log" && effect.log.message === "success",
          )
        ) {
          const run = yield* this.getRun(batch.runId);

          if (run?.status === "running" && starts === 1) {
            yield* this.pauseRun(batch.runId);
          }
        }

        return yield* apply;
      });
    }
  }

  const store = new PausingStore();
  onCleanup(() => Effect.runPromise(store.close()));

  const graph = loopy("pause-boundary", {
    input: {},
    run: () => {
      code("first", { in: {}, out: { kind: "value", type: "number" }, module: "./work.ts" });

      return policyWork();
    },
  });

  withBundles(graph);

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
      const run = activate({ store, executor, graph, runId: "run" });
      expect(yield* run).toEqual({ status: "paused" });
      expect(yield* store.getRun("run")).toMatchObject({ status: "paused" });
      expect((yield* store.getRun("run"))?.owner).toBeUndefined();
      expect((yield* store.getNodeRuns("run")).map((node) => node.status)).toEqual(["succeeded"]);
      expect((yield* store.getLogs("run")).map((log) => log.message)).toEqual(["success"]);
      expect(yield* store.dueRuns(new Date().toISOString(), 100)).toEqual([]);
      expect(starts).toBe(1);

      yield* store.wakeRun("run", new Date().toISOString());
      expect(yield* run).toEqual({ status: "succeeded", output: 42 });
      expect(starts).toBe(2);
      expect(yield* store.pauseRun("run")).toBe("not_claimable");
      expect(yield* store.wakeRun("run", new Date().toISOString())).toBe("not_claimable");
    }),
  );
});

test("a pause releases the retry lease and preserves the attempt across its deadline", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(newRun().createdAt));
      const retrying = yield* Deferred.make<void>();
      const store = new RetryGateStore(retrying);
      onCleanup(() => Effect.runPromise(store.close()));
      const graph = loopy("pause-retry", { input: {}, run: policyWork });
      withBundles(graph);
      const attempts: number[] = [];

      const executor: Executor = {
        lookup: () => Effect.succeed({ kind: "none" }),
        execute: (...[, attempt]) =>
          Effect.sync(() => {
            attempts.push(attempt);

            return attempt === 1 ? policyRetry : policySuccess;
          }),
      };

      yield* store.createRun(newRun());
      const run = activate({ store, executor, graph, runId: "run" });
      const worker = yield* Effect.forkChild(run);
      yield* Deferred.await(retrying);
      const before = yield* store.getNodeRuns("run");
      expect(before[0]?.status).toBe("retrying");
      yield* store.pauseRun("run");
      expect(yield* Fiber.join(worker)).toEqual({ status: "paused" });
      yield* TestClock.adjust(2000);
      const after = "2026-10-16T00:00:02.000Z";
      expect(yield* store.dueRuns(after, 100)).toEqual([]);
      expect(yield* store.getNodeRuns("run")).toEqual(before);
      expect(attempts).toEqual([1]);

      yield* store.wakeRun("run", after);
      expect(yield* run).toEqual({ status: "succeeded", output: 42 });
      expect(attempts).toEqual([1, 2]);
    }).pipe(Effect.provide(TestClock.layer())),
  );
});

test("recovery only writes for a stale pausing run and the active list includes it until release", async () => {
  const store = new MemorySqlStore({ leaseMs: 1000 });
  onCleanup(() => Effect.runPromise(store.close()));
  // Idle recoverPauses passes must skip SQLite write transactions until a pausing lease is stale.
  const writes = spyOn(store.driver, "transaction");
  onCleanup(() => writes.mockRestore());
  const at = newRun().createdAt;
  const active = store.queryRuns({ status: "active", limit: 5, now: at });

  await Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(at));
      yield* store.recoverPauses();
      expect(writes).not.toHaveBeenCalled();
      yield* store.createRun(newRun());
      yield* store.claim("run", "owner");
      yield* store.pauseRun("run");
      expect((yield* active).map((row) => row.status)).toEqual(["pausing"]);
      writes.mockClear();
      yield* store.recoverPauses();
      expect(writes).not.toHaveBeenCalled();
      yield* TestClock.adjust(1001);
      yield* store.recoverPauses();
      expect(writes).toHaveBeenCalledTimes(1);
      expect(yield* active).toEqual([]);
      expect((yield* store.getRun("run"))?.status).toBe("paused");
    }).pipe(Effect.provide(TestClock.layer())),
  );
});
