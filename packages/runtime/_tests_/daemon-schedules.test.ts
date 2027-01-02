import { expect, test } from "bun:test";
import type { Schedule } from "@loopy/core";
import { loopy } from "@loopy/sdk";
import { Deferred, Effect } from "effect";
import { TestClock } from "effect/testing";
import { newRun } from "../../core/_tests_/fixtures/run";
import { openRunStore } from "../src/store";
import { qualityTestRoot } from "./fixtures/quality-test-root";
import { daemonFor, runWithClock } from "./fixtures/service-runtime";
import { MemorySqlStore } from "./fixtures/stores";
import { eventually } from "./fixtures/wait";

const MINUTE = 60_000;

const BASE = Date.parse(newRun().createdAt);

const at = (offset: number) => new Date(BASE + offset).toISOString();

const graph = loopy("test", { input: {}, run: () => 42 });

function schedule(workspace: string): Omit<Schedule, "version"> {
  return {
    workspace,
    slug: "test",
    cron: "* * * * *",
    tz: "UTC",
    input: {},
    enabled: true,
    nextFireAt: at(0),
  };
}

const definition = Effect.succeed({ revision: "bundle", graph });

test("a reopened scheduler skips downtime, wakes at the next slot, and keeps the fire across restarts", async () => {
  const home = qualityTestRoot("schedule-restart");

  const start = Effect.gen(function* () {
    const store = yield* openRunStore(home);
    const daemon = yield* daemonFor(store, graph);
    yield* Effect.forkScoped(daemon.run);
    yield* TestClock.adjust(0);

    return store;
  });

  const firstFire = Effect.gen(function* () {
    const store = yield* start;
    expect(yield* store.listSchedules()).toMatchObject([{ nextFireAt: at(3 * MINUTE) }]);
    yield* TestClock.adjust(249);
    expect(yield* store.queryRuns({ limit: 20, now: at(3 * MINUTE) })).toEqual([]);
    yield* TestClock.adjust(1);
    const runs = yield* store.queryRuns({ limit: 20, now: at(3 * MINUTE) });
    expect(runs).toMatchObject([{ createdAt: at(3 * MINUTE), workspace: home }]);

    return runs.map(({ id }) => id);
  });

  await runWithClock(
    Effect.gen(function* () {
      yield* TestClock.setTime(BASE - 1);
      yield* openRunStore(home).pipe(
        Effect.flatMap((store) => store.putSchedule(schedule(home))),
        Effect.scoped,
      );
      yield* TestClock.setTime(BASE + 3 * MINUTE - 250);
      const fired = yield* Effect.scoped(firstFire);
      const store = yield* start;
      expect(yield* store.listSchedules()).toMatchObject([{ nextFireAt: at(4 * MINUTE) }]);
      const runs = yield* store.queryRuns({ limit: 20, now: at(3 * MINUTE) });
      expect(runs.map(({ id }) => id)).toEqual(fired);
      yield* TestClock.adjust(MINUTE);
      expect(yield* store.queryRuns({ limit: 20, now: at(4 * MINUTE) })).toHaveLength(2);
    }),
  );
});

test("definition lookup cannot carry a slot past its one-minute grace period", async () => {
  await runWithClock(
    Effect.gen(function* () {
      yield* TestClock.setTime(BASE + MINUTE - 1);
      const store = new MemorySqlStore();
      const lookup = yield* Deferred.make<void>();
      const definitionReady = yield* Deferred.make<void>();
      yield* store.putSchedule(schedule("/workspace"));

      const daemon = yield* daemonFor(store, graph, {
        definitionFor: () =>
          Deferred.succeed(lookup, undefined).pipe(
            Effect.andThen(Deferred.await(definitionReady)),
            Effect.andThen(definition),
          ),
      });

      yield* Effect.forkScoped(daemon.run);
      yield* Deferred.await(lookup);
      yield* TestClock.adjust(2);
      yield* Deferred.succeed(definitionReady, undefined);
      yield* TestClock.adjust(0);
      expect(yield* store.queryRuns({ limit: 20, now: at(MINUTE + 1) })).toEqual([]);
      expect(yield* store.listSchedules()).toMatchObject([{ nextFireAt: at(2 * MINUTE) }]);
    }),
  );
});

test("a batch of expired slots does not delay an eligible slot past its grace period", async () => {
  await runWithClock(
    Effect.gen(function* () {
      yield* TestClock.setTime(BASE + MINUTE - 1);
      const store = new MemorySqlStore();

      for (let index = 0; index < 33; index++) {
        yield* store.putSchedule({
          ...schedule("/workspace"),
          slug: `expired-${index}`,
          nextFireAt: at(-MINUTE),
        });
      }

      yield* store.putSchedule(schedule("/workspace"));
      const daemon = yield* daemonFor(store, graph);
      yield* Effect.forkScoped(daemon.run);
      const runs = store.queryRuns({ limit: 20, now: at(MINUTE - 1) });
      yield* eventually(
        "the eligible schedule to fire without advancing the clock",
        Effect.map(runs, (rows) => rows.length > 0),
        { timeoutMs: 2000 },
      );
      expect(yield* runs).toMatchObject([{ slug: "test", createdAt: at(MINUTE - 1) }]);
    }),
  );
});
