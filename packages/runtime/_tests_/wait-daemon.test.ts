import { expect, test } from "bun:test";
import { loopy, wait } from "@loopy/sdk";
import { type Cause, Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { newRun } from "../../core/_tests_/fixtures/run";
import { daemonFor, runWithClock } from "./fixtures/service-runtime";
import { MemorySqlStore } from "./fixtures/stores";
import { eventually } from "./fixtures/wait";

test("daemon leaves an indefinite sleep when a durable approval signal wakes its run", async () => {
  await runWithClock(
    Effect.gen(function* () {
      const now = Date.parse(newRun().createdAt);
      yield* TestClock.setTime(now);
      const store = new MemorySqlStore();

      const graph = loopy("prompt", {
        input: {},
        run: () => wait("approve", { payload: { kind: "value", type: "boolean" } }),
      });

      yield* store.createRun({ ...newRun(), input: {} });
      const errors: Cause.Cause<unknown>[] = [];

      const daemon = yield* daemonFor(store, graph, {
        onError: (cause) => {
          errors.push(cause);
        },
      });

      const running = yield* Effect.forkChild(daemon.run);
      yield* eventually(
        "the run to suspend unowned",
        Effect.map(store.getRun("run"), (run) => run?.status === "suspended" && !run.owner),
      );
      const hook = (yield* store.getWaits("run"))[0];

      if (!hook) {
        throw new Error("Missing wait.");
      }

      yield* store.resolveWait({
        token: hook.token,
        payload: true,
        at: new Date(now).toISOString(),
      });
      yield* eventually(
        "the hook to wake the daemon without advancing its clock",
        Effect.map(store.getRun("run"), (run) => run?.status === "succeeded"),
      );
      expect(yield* store.getRun("run")).toMatchObject({ status: "succeeded", output: true });
      expect(errors).toEqual([]);
      yield* daemon.stop;
      yield* Fiber.join(running);
    }),
  );
});
