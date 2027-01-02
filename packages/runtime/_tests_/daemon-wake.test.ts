import { expect, test } from "bun:test";
import type { Store } from "@loopy/core";
import { loopy } from "@loopy/sdk";
import { Deferred, Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { FakeExecutor, newRun } from "../../core/_tests_/fixtures/run";
import { daemonFor, runWithClock } from "./fixtures/service-runtime";
import { MemorySqlStore } from "./fixtures/stores";

const empty = loopy("empty", { input: {}, run: () => 42 });

test("daemon wakes for a newly committed run and shuts down owned work", async () => {
  await runWithClock(
    Effect.gen(function* () {
      const prepared = yield* Deferred.make<void>();
      const gate = yield* Deferred.make<void>();

      // Exercise an adapter that only offers full event subscriptions.
      const store: Store = new MemorySqlStore();
      store.subscribeWake = undefined;

      const daemon = yield* daemonFor(store, empty, {
        concurrency: 2,
        prepare: () =>
          Deferred.succeed(prepared, undefined).pipe(
            Effect.andThen(Deferred.await(gate)),
            Effect.as({ executor: new FakeExecutor(), graph: empty }),
          ),
      });

      const fiber = yield* Effect.forkChild(daemon.run);
      yield* TestClock.adjust(0);
      yield* store.createRun(newRun());
      yield* Deferred.await(prepared);
      const stopping = yield* Effect.forkChild(daemon.stop);
      yield* Deferred.succeed(gate, undefined);
      yield* Fiber.join(stopping);
      yield* Fiber.join(fiber);
      expect((yield* store.getRun("run"))?.status).toBe("succeeded");
    }),
  );
});
