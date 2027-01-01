import { expect, spyOn, test } from "bun:test";
import type { ExecutionKey, Executor } from "@loopy/core";
import { loopy, sh } from "@loopy/sdk";
import { Deferred, Effect, Exit, Fiber, Scope } from "effect";
import { newRun } from "../../core/_tests_/fixtures/run";
import { countPasses, daemonFor, nextPass } from "./fixtures/service-runtime";
import { MemorySqlStore } from "./fixtures/stores";
import { eventually } from "./fixtures/wait";

const graph = loopy("test", { input: {}, run: () => sh(["printf", "done"]) });

const completed = {
  kind: "succeeded" as const,
  output: { stdout: "done", stderr: "", exitCode: 0 },
  logs: [],
};

test("a full daemon skips backlog reads and admits six runs two at a time", async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const store = new MemorySqlStore();
        const passes = countPasses(store);
        const backlog = spyOn(store, "dueRuns");
        const wakeAt = spyOn(store, "nextWakeAt");
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            backlog.mockRestore();
            wakeAt.mockRestore();
          }),
        );
        const entered = yield* Deferred.make<void>();
        const gate = yield* Deferred.make<void>();
        const active = new Set<string>();
        const calls: string[] = [];
        let peak = 0;

        const executor: Executor = {
          lookup: () => Effect.succeed({ kind: "none" }),
          execute: Effect.fnUntraced(function* (key: ExecutionKey) {
            active.add(key.runId);
            calls.push(key.runId);
            peak = Math.max(peak, active.size);

            if (active.size === 2) {
              yield* Deferred.succeed(entered, undefined);
            }

            yield* Deferred.await(gate);
            expect((yield* store.getRun(key.runId))?.owner).toBeDefined();
            active.delete(key.runId);

            return completed;
          }, Effect.orDie),
        };

        const daemon = yield* daemonFor(store, graph, {
          concurrency: 2,
          executor,
        });

        for (let i = 0; i < 6; i++) {
          yield* store.createRun({ ...newRun(), id: String(i) });
        }

        yield* Effect.forkScoped(daemon.run);
        yield* Deferred.await(entered);
        yield* nextPass(daemon, passes);
        expect(backlog).toHaveBeenCalledTimes(1);
        expect(wakeAt).not.toHaveBeenCalled();
        expect(peak).toBe(2);
        yield* Deferred.succeed(gate, undefined);
        yield* eventually(
          "six succeeded runs",
          Effect.map(
            store.queryRuns({ status: "succeeded", limit: 200, now: newRun().createdAt }),
            (runs) => runs.length === 6,
          ),
        );
        expect(peak).toBe(2);
        expect(new Set(calls).size).toBe(6);
        expect(calls).toHaveLength(6);
      }),
    ),
  );
});

test.each(["explicit stop", "scope close"])("%s drains owned work", async (shutdown) => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const store = new MemorySqlStore();
        const entered = yield* Deferred.make<void>();
        const gate = yield* Deferred.make<void>();
        let aborted = false;

        const executor: Executor = {
          lookup: () => Effect.succeed({ kind: "none" }),
          execute: Effect.fnUntraced(function* (
            ...[, , , signal]: Parameters<Executor["execute"]>
          ) {
            const abort = () => {
              aborted = true;
            };

            signal.addEventListener("abort", abort, { once: true });
            yield* Deferred.succeed(entered, undefined);
            yield* Deferred.await(gate);
            // Successful attempt scope closure aborts this signal after the worker has finished.
            signal.removeEventListener("abort", abort);

            return completed;
          }),
        };

        const scope = yield* Scope.fork(yield* Effect.scope);

        const daemon = yield* daemonFor(store, graph, {
          executor,
        }).pipe(Effect.provideService(Scope.Scope, scope));

        yield* store.createRun(newRun());
        yield* store.createRun({ ...newRun(), id: "pending" });
        const running = yield* Effect.forkChild(daemon.run);
        yield* Deferred.await(entered);

        const stopping = yield* Effect.forkChild(
          shutdown === "scope close" ? Scope.close(scope, Exit.void) : daemon.stop,
        );

        yield* Effect.yieldNow;
        expect(aborted).toBe(false);
        yield* Deferred.succeed(gate, undefined);
        yield* Fiber.join(stopping);
        yield* Fiber.join(running);
        expect(aborted).toBe(false);
        expect((yield* store.getRun("run"))?.owner).toBeUndefined();
        expect((yield* store.getRun("run"))?.status).toBe("succeeded");
        expect((yield* store.getRun("pending"))?.status).toBe("queued");
      }),
    ),
  );
});
