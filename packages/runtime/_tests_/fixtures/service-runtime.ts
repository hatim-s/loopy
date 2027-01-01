import type { Executor, Graph, Store } from "@loopy/core";
import { Clock, Effect, type Scope } from "effect";
import { TestClock } from "effect/testing";
import { FakeExecutor } from "../../../core/_tests_/fixtures/run";
import { type DaemonOptions, makeDaemon } from "../../src/host";
import { openRunStore } from "../../src/store";
import { fixedClock } from "./clock";
import { runScoped } from "./test-scope";
import { eventually } from "./wait";

export const fixtureStore = (home: string) => runScoped(openRunStore(home));

export const runWithClock = <A, E>(program: Effect.Effect<A, E, Scope.Scope>) =>
  Effect.runPromise(program.pipe(Effect.scoped, Effect.provide(TestClock.layer())));

export function daemonFor(
  store: Store,
  graph: Graph,
  {
    executor = new FakeExecutor(),
    ...options
  }: Partial<Omit<DaemonOptions, "store">> & {
    executor?: Executor;
  } = {},
) {
  return makeDaemon({
    store,
    concurrency: 1,
    prepare: () => Effect.succeed({ graph, executor }),
    definitionFor: () => Effect.succeed({ revision: "bundle", graph }),
    ...options,
  });
}

/** A full daemon still recovers pauses and fires schedules, but skips the run backlog. */
export function countPasses(store: Pick<Store, "recoverPauses">) {
  let passes = 0;
  const recover = store.recoverPauses.bind(store);

  store.recoverPauses = () =>
    Effect.map(recover(), () => {
      passes++;
    });

  return () => passes;
}

// The first wake may land in a pass that began earlier, so two passes prove one started after the call.
export const nextPass = (daemon: { wake: Effect.Effect<void> }, passes: () => number) =>
  Effect.gen(function* () {
    const before = passes();

    for (const target of [before + 1, before + 2]) {
      yield* daemon.wake;
      yield* eventually(
        `daemon pass ${target}`,
        Effect.sync(() => passes() >= target),
      );
    }
  });

/** Starts the daemon loop under the service clock. The fixture scope stops it after the test. */
export function fixtureDaemon(options: DaemonOptions & { clock: { now(): number } }) {
  const passes = countPasses(options.store);

  return runScoped(
    Effect.gen(function* () {
      const daemon = yield* makeDaemon(options);
      yield* Effect.forkScoped(daemon.run);

      return { ...daemon, passes, pass: nextPass(daemon, passes) };
    }).pipe(Effect.provideService(Clock.Clock, fixedClock(options.clock.now))),
  );
}
