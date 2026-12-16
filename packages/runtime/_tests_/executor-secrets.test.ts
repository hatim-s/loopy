import { expect, test } from "bun:test";
import { attemptBudgetMs } from "@loopy/core";
import { Deferred, Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { LocalExecutor } from "../src/executor";
import { fixture } from "./fixtures/executor";

for (const stop of ["abort", "timeout"] as const) {
  test(`a stalled secret lookup honors ${stop} before a worker can claim the attempt`, async () => {
    const f = await fixture();
    const controller = new AbortController();

    await Effect.runPromise(
      Effect.gen(function* () {
        const entered = yield* Deferred.make<void>();

        const executor = new LocalExecutor({
          home: f.home,
          workspace: f.workspace,
          mode: "sandbox",
          secrets: ["cookie"],
          secretStore: {
            values: () => Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never)),
          },
          bundlePath: () => f.bundle,
        });

        const running = yield* executor
          .execute(f.key, 1, f.spec, controller.signal)
          .pipe(Effect.result, Effect.forkChild);

        yield* Deferred.await(entered);

        if (stop === "timeout") {
          yield* TestClock.adjust(attemptBudgetMs(f.spec) - 1);
          expect(running.pollUnsafe()).toBeUndefined();
          yield* TestClock.adjust(1);
        } else {
          controller.abort();
        }

        expect(yield* Fiber.join(running)).toMatchObject({
          _tag: "Failure",
          failure: { _tag: "ExecutorError", operation: stop === "abort" ? "execute" : "secret" },
        });
        expect(yield* executor.lookup(f.key, 1)).toEqual({ kind: "none" });
      }).pipe(Effect.provide(TestClock.layer())),
    );
  });
}
