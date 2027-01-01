import { expect, test } from "bun:test";
import { nodeIdSchema } from "@loopy/contract";
import type { RuntimeEvent, Store } from "@loopy/core";
import { Effect, Schema } from "effect";
import { newRun } from "../../core/_tests_/fixtures/run";
import { EVENT_RETENTION } from "../src/store/events";
import { runAt } from "./fixtures/clock";
import { memoryStore } from "./fixtures/stores";

const start = Date.parse(newRun().createdAt);

test("a throwing listener is dropped without disrupting committed batches or targeted wakes", async () => {
  const store = memoryStore();

  const batches: number[] = [];
  const wakes: (string | null)[] = [];
  const reads: Promise<Effect.Success<ReturnType<Store["getRun"]>>>[] = [];
  let failures = 0;

  const fail = () => {
    failures++;
    throw new Error("Listener failed.");
  };

  store.subscribe(fail);
  store.subscribeWake(null, fail);

  for (const id of ["run", "other", null]) {
    store.subscribeWake(id, () => wakes.push(id));
  }

  store.subscribe((events) => {
    events.length = 0;
  });

  const unsubscribe = store.subscribe((events) => {
    batches.push(events.length);
    reads.push(Effect.runPromise(store.getRun("run")));
  });

  await Effect.runPromise(store.createRun(newRun()));
  expect(await reads[0]).toEqual(newRun());
  await Effect.runPromise(store.claim("run", "owner"));
  unsubscribe();
  await Effect.runPromise(store.requestCancel("run"));
  expect(batches).toEqual([1, 1]);
  expect(wakes).toEqual([null, null, "run"]);
  expect(failures).toBe(2);
  expect(await Effect.runPromise(store.events(0, 10))).toHaveLength(3);
});

test("a listener that switches runs mid-commit only gets its new run on the next commit", () => {
  const store = memoryStore();
  const { epoch } = Effect.runSync(store.eventCursor());
  const received: RuntimeEvent[] = [];
  const listen = (batch: RuntimeEvent[]) => received.push(...batch);

  const change = store.subscribe(() => {
    change();
    stop();
    store.subscribe(listen, { epoch, after: 0, runId: "other", watch: "status" });
  });

  const stop = store.subscribe(listen);

  Effect.runSync(store.createRun(newRun()));
  Effect.runSync(store.createRun({ ...newRun(), id: "other" }));
  expect(received.map((event) => event.runId)).toEqual(["other"]);
});

test("retention keeps the exact 24-hour boundary and monotonic sequences", async () => {
  let time = start;
  const run = runAt(() => time);
  const store = memoryStore();

  await run(store.createRun(newRun()));
  time++;
  await run(store.claim("run", "owner"));
  time += EVENT_RETENTION.maxAgeMs;
  expect(await run(store.pruneEvents(new Date(time).toISOString()))).toBe(1);
  expect((await run(store.events(0, 10))).map((event) => event.sequence)).toEqual([2]);
  expect(await run(store.pruneEvents(new Date(time).toISOString()))).toBe(0);
  await run(store.heartbeat("run", "owner"));
  expect((await run(store.events(2, 10)))[0]?.sequence).toBe(3);
});

test("retention bounds recent rows to the newest maxRows", async () => {
  const store = memoryStore();

  await Effect.runPromise(store.createRun(newRun()));
  await Effect.runPromise(store.claim("run", "owner"));
  await Effect.runPromise(store.heartbeat("run", "owner"));
  // Copies the committed heartbeat so the table reaches the cap in one statement.
  store.driver.exec(`
    WITH RECURSIVE copies(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM copies WHERE n < ${EVENT_RETENTION.maxRows})
    INSERT INTO events(at,txn,entity,kind,run_id,record,node_id,slug,workspace)
    SELECT at, txn || '-' || n, entity, kind, run_id, record, node_id, slug, workspace
    FROM copies, events WHERE sequence = 3
  `);

  expect(await Effect.runPromise(store.pruneEvents(newRun().createdAt))).toBe(3);
  expect(store.driver.query("SELECT count(*) AS count FROM events").get()).toEqual({
    count: EVENT_RETENTION.maxRows,
  });
  expect(await Effect.runPromise(store.oldestEventSequence())).toBe(4);
  expect((await Effect.runPromise(store.eventCursor())).cursor).toBe(EVENT_RETENTION.maxRows + 3);
});

test("graph node, log and run events commit in reducer order within one transaction", async () => {
  const store = memoryStore();
  const run = runAt(() => start);
  await run(store.createRun(newRun()));
  await run(store.claim("run", "owner"));
  const key = { runId: "run", nodeId: Schema.decodeUnknownSync(nodeIdSchema)("0:code"), scope: [] };

  const node = {
    key,
    attempt: 1,
    maxAttempts: 1,
    startedAt: newRun().createdAt,
    receipt: "finished" as const,
  };

  await run(
    store.apply({
      runId: "run",
      token: "owner",
      effects: [
        { kind: "write_node_run", nodeRun: { ...node, status: "running" } },
        {
          kind: "write_log",
          executionKey: key,
          attempt: 1,
          log: { message: "hello", data: { nested: [1] } },
          at: node.startedAt,
        },
        {
          kind: "write_node_run",
          nodeRun: { ...node, status: "succeeded", output: 42, endedAt: node.startedAt },
        },
        { kind: "finish_run", outcome: { status: "succeeded", output: 42 }, at: node.startedAt },
      ],
    }),
  );
  await run(store.release("run", "owner"));
  const events = await run(store.events(0, 100));
  expect(events.slice(2, 6).every((event) => event.txn === events[2]?.txn)).toBe(true);
  expect(new Set(events.map((event) => event.txn)).size).toBe(4);
  expect(await run(store.events(2, 2))).toEqual(events.slice(2, 4));
  expect(
    events.map((event) => [event.sequence, event.entity, event.kind, event.runId, event.at]),
  ).toEqual([
    [1, "run", "created", "run", node.startedAt],
    [2, "run", "claimed", "run", node.startedAt],
    [3, "node", "running", "run", node.startedAt],
    [4, "log", "written", "run", node.startedAt],
    [5, "node", "succeeded", "run", node.startedAt],
    [6, "run", "finished", "run", node.startedAt],
    [7, "run", "released", "run", node.startedAt],
  ]);
});
