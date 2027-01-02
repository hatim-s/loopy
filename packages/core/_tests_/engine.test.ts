import { expect, test } from "bun:test";
import { type Json, refId } from "../src";
import { initialState, nextDeadline, step } from "../src/engine";
import {
  at,
  completed,
  dispatches,
  failed as failAttempt,
  start as launch,
  onlyDispatch,
} from "./fixtures/engine-control";
import { approveDemoGraph, commandGraph, nodeOf } from "./fixtures/graphs";

function sequence() {
  const graph = structuredClone(approveDemoGraph);
  const draft = nodeOf(graph, "code");
  const log = nodeOf(graph, "log");
  const end = nodeOf(graph, "join", "9:join");
  draft.module.bundleHash = "a".repeat(64);
  end.result = { kind: "value", value: { ref: refId(draft.id), path: [] } };
  graph.nodes = [draft, log, end];
  graph.edges = [
    { from: draft.id, to: log.id, kind: "next" },
    { from: log.id, to: end.id, kind: "next" },
  ];

  return graph;
}

function start(graph = sequence()) {
  const turn = launch(graph, { subject: "Engine" });

  return { graph, ...turn, dispatch: onlyDispatch(turn) };
}

test("approve sequence prefix dispatches resolved code, records log and final join", () => {
  const f = start();
  expect(f.dispatch.spec).toMatchObject({ kind: "code", input: { subject: "Engine" } });
  const result = step(f.graph, f.state, completed(f.dispatch.executionKey, 1, { words: 42 }));
  expect(result.state.phase).toEqual({
    kind: "finished",
    outcome: { status: "succeeded", output: { words: 42 } },
  });
  expect(
    result.state.nodeRuns.map((node) => [String(node.key.nodeId), node.key.scope, node.status]),
  ).toEqual([
    ["0:draft", [], "succeeded"],
    ["1:log", [], "succeeded"],
    ["9:join", [], "succeeded"],
  ]);
  expect(result.effects).toContainEqual(
    expect.objectContaining({
      kind: "write_log",
      log: expect.objectContaining({ message: "Draft ready" }),
    }),
  );
  expect(result.effects.slice(0, result.settledEffectCount)).toEqual([
    expect.objectContaining({
      kind: "write_node_run",
      nodeRun: expect.objectContaining({ key: f.dispatch.executionKey, status: "succeeded" }),
    }),
  ]);
  expect(f.state.nodeRuns[0]?.status).toBe("running");
  expect(step(f.graph, f.state, completed(f.dispatch.executionKey, 1, { words: 42 }))).toEqual(
    result,
  );
});

test("retry backoff persists the deadline, does not dispatch early, increments the same key", () => {
  const f = start();

  const failed = failAttempt(f.graph, f.state, f.dispatch.executionKey);

  expect(failed.state.nodeRuns[0]).toMatchObject({
    status: "retrying",
    attempt: 1,
    nextRetryAt: "2026-10-20T00:00:01.000Z",
  });
  expect(dispatches(step(f.graph, failed.state, { kind: "retry_due", at }).effects)).toEqual([]);

  const retried = step(f.graph, failed.state, {
    kind: "retry_due",
    at: "2026-10-20T00:00:01.000Z",
  });

  expect(onlyDispatch(retried)).toMatchObject({
    executionKey: f.dispatch.executionKey,
    attempt: 2,
  });
  expect(step(f.graph, retried.state, completed(f.dispatch.executionKey, 1, { words: 1 }))).toEqual(
    { state: retried.state, effects: [], settledEffectCount: 0 },
  );
});

const invalidOutputs: Json[] = [{ words: "invalid" }, { words: 2, text: "x".repeat(1024 * 1024) }];

test.each(invalidOutputs)("invalid or oversized output fails without retries", (output) => {
  const f = start();
  const result = step(f.graph, f.state, completed(f.dispatch.executionKey, 1, output));
  expect(result.state.phase).toMatchObject({ kind: "finished", outcome: { status: "failed" } });
  expect(nextDeadline(result.state.nodeRuns)).toBeNull();
});

test("resume from completed node runs skips code and reconstructs final output", () => {
  const f = start();
  const done = step(f.graph, f.state, completed(f.dispatch.executionKey, 1, { words: 3 }));
  const state = initialState("run", { subject: "Engine" }, done.state.nodeRuns.slice(0, 1));
  const resumed = step(f.graph, state, { kind: "run_started", at });
  expect(dispatches(resumed.effects)).toEqual([]);
  expect(resumed.state.phase).toMatchObject({
    kind: "finished",
    outcome: { output: { words: 3 } },
  });
});

test("a missing input reference fails its consuming node before dispatch", () => {
  const result = launch(sequence());
  expect(result.state.nodeRuns).toMatchObject([
    {
      status: "failed",
      error: { code: "validation", message: expect.stringContaining("completed output") },
    },
  ]);
  expect(dispatches(result.effects)).toEqual([]);
});

test("rate denial fences stale decisions and reserves the same attempt until the deadline", () => {
  const f = start();

  const event = {
    kind: "rate_limited" as const,
    executionKey: f.dispatch.executionKey,
    attempt: 1,
    retryAt: "2026-10-20T00:01:00.000Z",
    at,
  };

  const limited = step(f.graph, f.state, event);
  expect(limited.state.nodeRuns[0]).toMatchObject({
    status: "rate_limited",
    attempt: 1,
    nextRetryAt: event.retryAt,
  });
  expect(nextDeadline(limited.state.nodeRuns)).toBe(event.retryAt);
  const early = step(f.graph, limited.state, { kind: "retry_due", at });
  expect(early.effects).toEqual([]);
  expect(nextDeadline(early.state.nodeRuns)).toBe(event.retryAt);
  const due = step(f.graph, limited.state, { kind: "retry_due", at: event.retryAt });
  expect(due.effects).toContainEqual(f.dispatch);
  expect(step(f.graph, due.state, { ...event, attempt: 2 }).effects).toEqual([]);
});

test("stale completions emit no logs and completion and log nodes use write_log", () => {
  const f = start();
  const event = completed(f.dispatch.executionKey, 1, { words: 42 });
  event.result.logs.push({ message: "attempt", data: { count: 1 } });
  const result = step(f.graph, f.state, event);
  expect(result.effects.filter((effect) => effect.kind === "write_log")).toMatchObject([
    { log: { message: "attempt", data: { count: 1 } }, attempt: 1 },
    { log: { message: "Draft ready" }, attempt: 1 },
  ]);
  expect(step(f.graph, f.state, { ...event, attempt: 2 }).effects).toEqual([]);
  const foreign = { ...event, executionKey: { ...event.executionKey, runId: "other" } };
  expect(step(f.graph, f.state, foreign).effects).toEqual([]);
});

for (const retryOnExit of [false, true]) {
  test(`command exit retry policy honors retryOnExit=${retryOnExit}`, () => {
    const graph = commandGraph(["false"], { retryOnExit });

    const started = launch(graph);
    const dispatch = onlyDispatch(started);

    const failed = step(graph, started.state, {
      kind: "execution_failed",
      executionKey: dispatch.executionKey,
      attempt: 1,
      at,
      error: { code: "exit", message: "Command exited with code 2" },
      logs: [],
    });

    expect(failed.state.nodeRuns[0]?.status).toBe(retryOnExit ? "retrying" : "failed");
    expect(nextDeadline(failed.state.nodeRuns) !== null).toBe(retryOnExit);
  });
}

test("graph retry delay caps at sixty seconds across repeated failures", () => {
  const graph = sequence();
  nodeOf(graph, "code").retry.attempts = 10;
  const f = start(graph);
  let state = f.state;
  let time = Date.parse(at);
  const delays: number[] = [];

  for (let attempt = 1; attempt < 10; attempt++) {
    const failed = step(f.graph, state, {
      kind: "execution_failed",
      executionKey: f.dispatch.executionKey,
      attempt,
      at: new Date(time).toISOString(),
      error: { code: "execution", message: "retry" },
      logs: [],
    });

    const retryAt = nextDeadline(failed.state.nodeRuns);

    if (retryAt === null) {
      throw new Error("Expected retry deadline");
    }

    delays.push(Date.parse(retryAt) - time);
    time = Date.parse(retryAt);
    const resumed = step(f.graph, failed.state, { kind: "retry_due", at: retryAt });
    expect(onlyDispatch(resumed).attempt).toBe(attempt + 1);
    state = resumed.state;
  }

  expect(delays).toEqual([1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000, 60000]);
});
