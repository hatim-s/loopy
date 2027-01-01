import { expect, test } from "bun:test";
import { join } from "node:path";
import {
  type ExecutionResult,
  type Executor,
  type Json,
  MAX_LOG_BYTES,
  type RuntimeEvent,
} from "@loopy/core";
import { loopy, sh } from "@loopy/sdk";
import { Deferred, Effect, Fiber } from "effect";
import { newRun } from "../../core/_tests_/fixtures/run";
import { activate } from "../src/host";
import { qualityTestRoot } from "./fixtures/quality-test-root";
import { closeTestStore, openTestStore } from "./fixtures/stores";
import { onCleanup } from "./fixtures/test-scope";

const graph = loopy("live-logs", { input: {}, run: () => sh(["true"]) });

const liveLog = { message: "stdout", data: "first\n" };

const tailLog = { message: "stderr", data: "second\n" };

const output = { stdout: "first\n", stderr: "second\n", exitCode: 0 };

const finished: ExecutionResult = { kind: "succeeded", output, logs: [liveLog, tailLog] };

const uncertain: ExecutionResult = {
  kind: "failed",
  error: { code: "uncertain", message: "Worker stopped after starting." },
  exitCode: null,
  logs: [],
};

for (const result of [finished, uncertain]) {
  test(`live logs survive interruption and ${result.kind} receipt reconciliation`, async () => {
    const file = join(qualityTestRoot("host-live-logs"), "runs.sqlite");
    const store = openTestStore(file);
    const received: RuntimeEvent[] = [];
    onCleanup(store.subscribe((events) => received.push(...events)));

    const prefix = await Effect.runPromise(
      Effect.gen(function* () {
        const published = yield* Deferred.make<void>();

        const executor: Executor = {
          lookup: () => Effect.succeed({ kind: "none" }),
          execute: (...[, , , , publish]) =>
            publish
              ? publish(0, [liveLog]).pipe(
                  Effect.andThen(Deferred.succeed(published, undefined)),
                  Effect.andThen(Effect.never),
                )
              : Effect.die(new Error("Activation did not supply a log publisher.")),
        };

        yield* store.createRun(newRun());
        const running = yield* Effect.forkChild(activate({ store, executor, graph, runId: "run" }));
        yield* Deferred.await(published);
        expect((yield* store.getRun("run"))?.status).toBe("running");
        const logs = yield* store.getLogs("run");
        expect(logs).toMatchObject([{ seq: 1, position: { attempt: 1, index: 0 }, ...liveLog }]);
        expect(received.flatMap((event) => (event.entity === "log" ? [event.record] : []))).toEqual(
          logs,
        );
        yield* Fiber.interrupt(running);

        return logs;
      }),
    );

    closeTestStore(store);
    const reopened = openTestStore(file);

    const executor: Executor = {
      lookup: () => Effect.succeed({ kind: "finished", result }),
      execute: () => Effect.die(new Error("A reconciled attempt must not run again.")),
    };

    await Effect.runPromise(
      Effect.gen(function* () {
        expect(yield* reopened.getLogs("run")).toEqual(prefix);
        expect((yield* activate({ store: reopened, executor, graph, runId: "run" })).status).toBe(
          result.kind,
        );
        const logs = yield* reopened.getLogs("run");
        expect(logs.slice(0, 1)).toEqual(prefix);
        expect(logs.slice(1)).toMatchObject(
          result.kind === "succeeded"
            ? [{ seq: 2, position: { attempt: 1, index: 1 }, ...tailLog }]
            : [],
        );
        const replay = yield* reopened.events(0, 100);
        expect(replay.flatMap((event) => (event.entity === "log" ? [event.record] : []))).toEqual(
          logs,
        );
      }),
    );
  });
}

test("log appends fence the owner and attempt and commit log usage atomically", () => {
  const store = openTestStore(":memory:");
  const at = newRun().createdAt;
  const node = graph.nodes[0];

  if (!node) {
    throw new Error("Test graph requires a command node.");
  }

  const executionKey = { runId: "run", nodeId: node.id, scope: [] };
  const batch = { executionKey, attempt: 2, token: "current", index: 0, logs: [liveLog], at };
  const run = Effect.runSync;

  run(store.createRun(newRun()));
  run(store.claim("run", "previous"));
  run(store.release("run", "previous"));
  run(store.claim("run", "current"));
  run(
    store.apply({
      runId: "run",
      token: "current",
      effects: [
        {
          kind: "write_node_run",
          nodeRun: {
            key: executionKey,
            attempt: 2,
            maxAttempts: 2,
            status: "running",
            startedAt: at,
            receipt: "none",
          },
        },
      ],
    }),
  );

  expect(
    run(Effect.result(store.appendAttemptLogs({ ...batch, token: "previous" }))),
  ).toMatchObject({
    failure: { _tag: "OwnershipError" },
  });
  expect(run(Effect.result(store.appendAttemptLogs({ ...batch, attempt: 1 })))).toMatchObject({
    failure: { reason: "rejected" },
  });
  expect(run(Effect.result(store.appendAttemptLogs({ ...batch, index: 1 })))).toMatchObject({
    failure: { reason: "rejected" },
  });
  expect(
    run(
      Effect.result(
        store.appendAttemptLogs({
          ...batch,
          logs: [liveLog, { message: "large", data: "a".repeat(MAX_LOG_BYTES) }],
        }),
      ),
    ),
  ).toMatchObject({ failure: { reason: "rejected" } });
  expect(run(store.getLogs("run"))).toEqual([]);

  run(store.pauseRun("run"));
  run(store.appendAttemptLogs(batch));
  run(store.appendAttemptLogs(batch));
  expect(run(Effect.result(store.appendAttemptLogs({ ...batch, logs: [tailLog] })))).toMatchObject({
    failure: { reason: "rejected" },
  });
  expect(run(store.getLogs("run"))).toMatchObject([{ seq: 1, ...liveLog }]);
  expect(run(store.events(0, 100)).filter((event) => event.entity === "log")).toHaveLength(1);

  const nested = (n: number) => JSON.parse("[".repeat(20_000) + n + "]".repeat(20_000));

  const append = (data: Json) =>
    store.appendAttemptLogs({ ...batch, index: 1, logs: [{ message: "deep", data }] });

  run(append({ value: nested(1), flag: true }));
  run(append({ flag: true, value: nested(1) }));
  expect(run(Effect.result(append({ flag: true, value: nested(2) })))).toMatchObject({
    failure: { reason: "rejected" },
  });
  expect(run(store.getLogs("run"))).toHaveLength(2);
});

test("interleaved attempt logs keep independent byte caps and one run sequence", () => {
  const store = openTestStore(":memory:");
  const run = Effect.runSync;
  const at = newRun().createdAt;
  const node = graph.nodes[0];

  if (!node) {
    throw new Error("Test graph requires a command node.");
  }

  const executionKey = { runId: "run", nodeId: node.id, scope: [] };

  const log = (attempt: number, index: number, data: string) => ({
    kind: "write_log" as const,
    executionKey,
    attempt,
    index,
    log: { message: "stdout", data },
    at,
  });

  const apply = (...effects: ReturnType<typeof log>[]) =>
    store.apply({ runId: "run", token: "owner", effects });

  run(store.createRun(newRun()));
  run(store.claim("run", "owner"));
  const prefix = Array.from(Array(70).keys(), (index) => log(1, index, "x".repeat(800)));
  const other = log(2, 0, "y".repeat(12000));
  run(apply(...prefix, other, ...prefix, log(1, 70, "last")));
  expect(run(store.getLogs("run")).slice(70)).toMatchObject([
    { seq: 71, position: { attempt: 2, index: 0 } },
    { seq: 72, position: { attempt: 1, index: 70 } },
  ]);
  expect(() => run(apply(log(2, 1, "rollback"), log(1, 71, other.log.data)))).toThrow(
    "Attempt logs exceed",
  );
  expect(() => run(apply(...prefix, log(1, 70, "changed")))).toThrow("differs");
  expect(run(store.getLogs("run"))).toHaveLength(72);
});
