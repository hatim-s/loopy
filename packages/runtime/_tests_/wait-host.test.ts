import { expect, test } from "bun:test";
import { join } from "node:path";
import { runSnapshotViewSchema } from "@loopy/contract";
import { type Executor, graphRevision, type Json, type Store } from "@loopy/core";
import { code, finally_, log, loopy, parallel, sleep, uuid, wait } from "@loopy/sdk";
import { Deferred, Effect, Schema } from "effect";
import { FakeExecutor, newRun } from "../../core/_tests_/fixtures/run";
import { activate } from "../src/host";
import { makeLocalService, Registry } from "../src/local";
import { runAt } from "./fixtures/clock";
import { withBundles } from "./fixtures/compiled";
import { qualityTestRoot } from "./fixtures/quality-test-root";
import { closeTestStore, MemorySqlStore, openTestStore } from "./fixtures/stores";

const payload = { kind: "record", fields: { approved: "boolean" } } as const;

const approval = loopy("approval", {
  input: {},
  run: () => wait("approve", { timeout: "1s", payload }),
});

async function fixture(graph = approval) {
  const home = qualityTestRoot("wait-host");
  let now = Date.parse("2026-10-20T00:00:00.000Z");

  // The service, store and host share this clock.
  const run = runAt(() => now);

  const file = join(home, "runs.sqlite");
  const store = openTestStore(file);
  const service = makeLocalService({ home, store });

  const registry = await Effect.runPromise(Registry.make(home));
  const { revision, graphJson } = await graphRevision(withBundles(graph));
  await Bun.write(registry.graphPath(revision), graphJson);
  await run(
    store.createRun({ ...newRun(), slug: graph.name, revision, input: {}, workspace: home }),
  );
  const executor = new FakeExecutor();

  return {
    run,
    now: () => new Date(now).toISOString(),
    store,
    service,
    executor,
    file,
    resume: (options: Partial<Parameters<typeof activate>[0]> = {}) =>
      run(activate({ store, graph, executor, runId: "run", ...options })),
    advance: (ms: number) => {
      now += ms;
    },
  };
}

test("approval suspends without executing, a named signal wakes once, and restart continues", async () => {
  const f = await fixture();
  expect(await f.resume()).toEqual({ status: "suspended" });
  expect(f.executor.calls).toEqual([]);
  expect((await f.run(f.store.getRun("run")))?.owner).toBeUndefined();
  expect(await f.run(f.store.dueRuns(f.now(), 100))).toHaveLength(0);
  const view = (await f.run(f.service.runSnapshot("run"))).run;
  expect(view.waitingOn?.hook).toBe("approve");

  const send = (approved: boolean | string) =>
    f.run(f.service.resolveNamedHook("run", "approve", { approved }));

  await expect(send("bad")).rejects.toMatchObject({ code: "bad_request" });
  expect((await send(true)).waitingOn).toBeNull();
  await expect(send(false)).rejects.toMatchObject({ code: "unknown_hook" });
  Schema.decodeUnknownSync(runSnapshotViewSchema)(await f.run(f.service.runSnapshot("run")));
  closeTestStore(f.store);
  const reopened = openTestStore(f.file);

  expect(await f.resume({ store: reopened })).toEqual({
    status: "succeeded",
    output: { approved: true },
  });
  expect(f.executor.calls).toEqual([]);
});

test("an opaque token resolves and timeout rehydration preserves the original deadline", async () => {
  const f = await fixture();
  await f.resume();
  const original = await f.run(f.store.getRun("run"));
  f.advance(500);
  await f.resume();
  expect(await f.run(f.store.getRun("run"))).toMatchObject({
    wakeAt: original?.status === "suspended" ? original.wakeAt : "missing",
  });
  const hook = (await f.run(f.store.getWaits("run")))[0];

  if (!hook) {
    throw new Error("Missing hook.");
  }

  await f.run(f.service.resolveHook(hook.token, { approved: false }));
  expect(await f.resume()).toEqual({
    status: "succeeded",
    output: { approved: false },
  });
});

test("wait deadline fails on resume and sleep resumes once from its persisted deadline", async () => {
  const f = await fixture();
  await f.resume();
  f.advance(1000);
  expect(await f.resume()).toEqual({
    status: "failed",
    error: "Wait timed out.",
  });
  expect(await f.run(f.store.getWaits("run"))).toMatchObject([{ expiredAt: f.now() }]);

  const graph = loopy("sleeping", {
    input: {},
    run: () => {
      sleep("1s");

      return "awake";
    },
  });

  await f.run(f.store.createRun({ ...newRun(), id: "sleep", input: {} }));
  expect(await f.resume({ graph, runId: "sleep" })).toEqual({
    status: "suspended",
  });
  const slept = await f.run(f.store.getRun("sleep"));
  f.advance(500);
  await f.resume({ graph, runId: "sleep" });
  expect(await f.run(f.store.getRun("sleep"))).toMatchObject({
    wakeAt: slept?.status === "suspended" ? slept.wakeAt : "missing",
  });
  f.advance(500);
  expect(await f.resume({ graph, runId: "sleep" })).toEqual({
    status: "succeeded",
    output: "awake",
  });
  expect(f.executor.calls).toEqual([]);
});

test("a parallel completion observes a hook resolved through another connection", async () => {
  const graph = loopy("both", {
    input: {},
    run: () =>
      parallel({
        approval: () => wait("approve", { payload: { kind: "value", type: "boolean" } }),
        work: () =>
          code("work", { in: {}, out: { kind: "value", type: "number" }, module: "./work.ts" }),
      }),
  });

  const f = await fixture(graph);
  const sender = openTestStore(f.file);

  const executor: Executor = {
    lookup: () => Effect.succeed({ kind: "none" }),
    execute: () =>
      Effect.gen(function* () {
        const hook = (yield* f.store.getWaits("run"))[0];

        if (!hook) {
          throw new Error("Wait was not persisted before dispatch.");
        }

        expect(
          (yield* sender.resolveWait({
            token: hook.token,
            payload: true,
            at: f.now(),
          })).kind,
        ).toBe("resolved");

        return { kind: "succeeded" as const, output: 42, logs: [] };
      }).pipe(Effect.orDie),
  };

  expect(await f.resume({ executor })).toEqual({
    status: "succeeded",
    output: { approval: true, work: 42 },
  });
});

test("parallel dispatches run concurrently and sampling completes without an executor", async () => {
  const store = new MemorySqlStore();
  const bothStarted = Deferred.makeUnsafe<void>();
  let active = 0;

  const graph = loopy("concurrent", {
    input: {},
    run: () =>
      parallel({
        a: () => code("a", { in: {}, out: { kind: "value", type: "number" }, module: "./a.ts" }),
        b: () => code("b", { in: {}, out: { kind: "value", type: "number" }, module: "./b.ts" }),
        entropy: () => uuid(),
      }),
  });

  withBundles(graph);

  // Each execution holds until both have started, so a serial host times out instead of passing.
  const executor: Executor = {
    lookup: () => Effect.succeed({ kind: "none" as const }),
    execute: () =>
      Effect.gen(function* () {
        active++;

        if (active === 2) {
          yield* Deferred.succeed(bothStarted, undefined);
        }

        yield* Deferred.await(bothStarted).pipe(
          Effect.timeoutOrElse({
            duration: "5 seconds",
            orElse: () => Effect.die(new Error("The second dispatch never started.")),
          }),
        );

        return { kind: "succeeded" as const, output: 1, logs: [] };
      }),
  };

  await Effect.runPromise(store.createRun(newRun()));
  expect((await Effect.runPromise(activate({ store, executor, graph, runId: "run" }))).status).toBe(
    "succeeded",
  );
  expect(active).toBe(2);
});

test("cancelling a suspended approval expires its token once the host cancels its pending node", async () => {
  const f = await fixture();
  await f.resume();
  const wait = (await f.run(f.store.getWaits("run")))[0];

  if (!wait) {
    throw new Error("Missing wait.");
  }

  expect((await f.run(f.service.cancelRun("run"))).status).toBe("cancelling");
  // The run is due again, as a paused run is not, so a host finishes the request at once.
  expect(await f.run(f.store.dueRuns(f.now(), 10))).toMatchObject([
    { id: "run", status: "cancelling" },
  ]);
  expect(await f.resume()).toEqual({
    status: "cancelled",
  });
  expect(await f.run(f.store.getNodeRuns("run"))).toMatchObject([{ status: "cancelled" }]);
  expect((await f.run(f.store.getWaits("run")))[0]?.expiredAt).toBeDefined();
  await expect(f.run(f.service.resolveHook(wait.token, { approved: true }))).rejects.toMatchObject({
    code: "unknown_hook",
  });
});

test("cancelling a suspended run runs its finally cleanup before the run ends", async () => {
  const graph = loopy("cleanup", {
    input: {},
    run: () =>
      finally_(
        () => wait("approve", { payload: { kind: "value", type: "boolean" } }),
        () => log("cleaned up"),
      ),
  });

  const f = await fixture(graph);
  await f.resume();
  expect((await f.run(f.service.cancelRun("run"))).status).toBe("cancelling");
  expect(await f.resume()).toEqual({ status: "cancelled" });
  expect((await f.run(f.store.getNodeRuns("run"))).map((node) => node.status)).not.toContain(
    "waiting",
  );
  expect((await f.run(f.store.getLogs("run"))).map((log) => log.message)).toEqual(["cleaned up"]);
});

test("an indefinite signal advances its branch before a long sibling completes", async () => {
  const graph = loopy("prompt", {
    input: {},
    run: () =>
      parallel({
        approval: () => {
          const decision = wait("approve", { payload: { kind: "value", type: "boolean" } });

          return code("after", {
            in: { decision },
            out: { kind: "value", type: "number" },
            module: "./after.ts",
          });
        },
        long: () =>
          code("long", { in: {}, out: { kind: "value", type: "number" }, module: "./long.ts" }),
      }),
  });

  const f = await fixture(graph);
  const gate = Deferred.makeUnsafe<void>();

  const executor: Executor = {
    lookup: () => Effect.succeed({ kind: "none" }),
    execute: (...[, , spec]) =>
      Effect.gen(function* () {
        if (spec.kind !== "code") {
          throw new Error("Expected code.");
        }

        if ("decision" in spec.input) {
          expect(spec.input).toEqual({ decision: true });
          yield* Deferred.succeed(gate, undefined);

          return { kind: "succeeded" as const, output: 1, logs: [] };
        }

        const hook = (yield* f.store.getWaits("run"))[0];

        if (!hook) {
          throw new Error("Missing hook.");
        }

        yield* f.store.resolveWait({
          token: hook.token,
          payload: true,
          at: f.now(),
        });

        yield* Deferred.await(gate);

        return { kind: "succeeded" as const, output: 2, logs: [] };
      }).pipe(Effect.orDie),
  };

  expect(await f.resume({ executor })).toEqual({
    status: "succeeded",
    output: { approval: 1, long: 2 },
  });
}, 1000);

test("a resolved JSON hook survives the next wait and run completion beyond SQLite's JSON depth limit", async () => {
  const f = await fixture(
    loopy("deep", {
      input: {},
      run: () => {
        wait("data", { payload: { kind: "value", type: "json" } });

        return wait("approve", { payload });
      },
    }),
  );

  let data: Json = 1;

  for (let depth = 0; depth < 1002; depth++) {
    data = [data];
  }

  await f.resume();
  await f.run(f.service.resolveNamedHook("run", "data", data));
  expect(await f.resume()).toEqual({ status: "suspended" });
  const { hooks } = await f.run(f.service.runSnapshot("run"));
  expect(hooks.map(({ seq, name }) => [seq, name])).toEqual([
    [1, "data"],
    [2, "approve"],
  ]);
  expect(JSON.stringify(hooks[0]?.payload)).toBe(JSON.stringify(data));
  await f.run(f.service.resolveNamedHook("run", "approve", { approved: true }));
  expect(await f.resume()).toEqual({ status: "succeeded", output: { approved: true } });
  expect((await f.run(f.store.getWaits("run"))).some((wait) => wait.expiredAt)).toBe(false);
});

test("a named signal skips a timed-out wait the reducer has not expired yet", async () => {
  const graph = loopy("approvals", {
    input: {},
    run: () =>
      parallel({
        timed: () => wait("approve", { payload, timeout: "1s" }),
        open: () => wait("approve", { payload }),
      }),
  });

  const f = await fixture(graph);
  await f.resume();

  const send = () => f.run(f.service.resolveNamedHook("run", "approve", { approved: true }));
  await expect(send()).rejects.toMatchObject({ code: "bad_request" });
  const store: Store = f.store;
  store.resolveNamedWait = undefined;
  await expect(send()).rejects.toMatchObject({ code: "bad_request" });
  f.advance(1000);
  await send();

  const waits = await f.run(f.store.getWaits("run"));
  expect(waits.map((wait) => wait.resolvedAt ?? null)).toEqual([null, f.now()]);
  await expect(send()).rejects.toMatchObject({ code: "unknown_hook" });
});
