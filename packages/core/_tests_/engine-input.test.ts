import { expect, test } from "bun:test";
import { type Graph, isRecord, type Json, nodeRunSchema, outputBytes } from "../src";
import { initialState, step } from "../src/engine";
import { decode } from "./fixtures/decode";
import { at, completed, dispatches, failed, onlyDispatch, start } from "./fixtures/engine-control";
import { approveDemoGraph, commandGraph, mapGraph, nodeOf } from "./fixtures/graphs";

function codeGraph(): Graph {
  const graph = structuredClone(approveDemoGraph);
  const node = nodeOf(graph, "code");
  node.module.bundleHash = "a".repeat(64);

  return { ...graph, nodes: [node], edges: [], outputs: null };
}

function succeed(graph: Graph, turn: ReturnType<typeof start>) {
  const { executionKey, attempt } = onlyDispatch(turn);

  return step(graph, turn.state, completed(executionKey, attempt, { words: 1 }));
}

test("code records resolved inputs before dispatch and keeps its own snapshot", () => {
  const graph = codeGraph();
  const input = { subject: { nested: ["first"] }, unused: "not passed to code" };
  const result = start(graph, input);
  const dispatch = onlyDispatch(result);
  const recorded = result.state.nodeRuns[0];

  if (!recorded || dispatch.spec.kind !== "code") {
    throw new Error("Expected captured code dispatch.");
  }

  expect(dispatch.spec).toMatchObject({ kind: "code", input: { subject: input.subject } });
  expect(recorded.inputView).toEqual({ state: "available", value: { subject: input.subject } });
  expect(decode(nodeRunSchema)(recorded).inputView).toEqual(recorded.inputView);
  expect(result.effects[0]).toEqual({ kind: "write_node_run", nodeRun: recorded });
  expect(result.effects[1]).toBe(dispatch);

  const subject = dispatch.spec.input.subject;

  if (!isRecord(subject)) {
    throw new Error("Expected a nested subject in the execution input.");
  }

  Object.assign(subject, { nested: ["executor mutation"] });
  expect(input.subject).toEqual({ nested: ["first"] });
  dispatch.spec.input.subject = "executor mutation";
  expect(recorded.inputView).toEqual({ state: "available", value: { subject: input.subject } });
  const done = succeed(graph, result);
  expect(done.state.nodeRuns[0]).toMatchObject({
    status: "succeeded",
    receipt: "finished",
    inputView: recorded.inputView,
  });
  expect(dispatches(done.effects)).toEqual([]);
});

test("map iterations capture their own resolved item and index", () => {
  const graph = structuredClone(mapGraph);
  const map = nodeOf(graph, "map");
  const code = nodeOf(codeGraph(), "code");
  map.concurrency = 2;
  code.id = map.body;
  code.scope = map.id;
  code.in = { item: { ref: map.item, path: [] }, index: { ref: map.index, path: [] } };
  graph.nodes = [map, code, nodeOf(graph, "join")];

  const input = { items: ["first", "second", "queued"] };
  const result = start(graph, input);
  expect(dispatches(result.effects).map((dispatch) => dispatch.spec)).toMatchObject([
    { input: { item: "first", index: 0 } },
    { input: { item: "second", index: 1 } },
  ]);
  expect(
    result.state.nodeRuns.map((run) => ({
      scope: run.key.scope.map((part) => part.index),
      inputView: run.inputView,
    })),
  ).toEqual([
    { scope: [0], inputView: { state: "available", value: { item: "first", index: 0 } } },
    { scope: [1], inputView: { state: "available", value: { item: "second", index: 1 } } },
  ]);

  const reversed = initialState("run", input, [...result.state.nodeRuns].reverse());
  const replay = step(graph, reversed, { kind: "run_started", at });
  expect(dispatches(replay.effects)).toEqual(dispatches(result.effects));
});

test("each retry captures the actual resolved input and retains failure metadata", () => {
  const graph = codeGraph();
  const first = start(graph, { subject: "first" });
  const dispatch = onlyDispatch(first);

  const retrying = failed(graph, first.state, dispatch.executionKey);
  expect(retrying.state.nodeRuns[0]?.inputView).toEqual({
    state: "available",
    value: { subject: "first" },
  });

  const retried = step(
    graph,
    { ...retrying.state, input: { subject: "second" } },
    {
      kind: "retry_due",
      at: "2026-10-20T00:00:01.000Z",
    },
  );

  expect(onlyDispatch(retried).spec).toMatchObject({ input: { subject: "second" } });
  expect(retried.state.nodeRuns[0]).toMatchObject({
    attempt: 2,
    inputView: { state: "available", value: { subject: "second" } },
  });
  expect(succeed(graph, retried).state.nodeRuns[0]?.inputView).toEqual(
    retried.state.nodeRuns[0]?.inputView,
  );

  const terminal = step(graph, retried.state, {
    kind: "execution_failed",
    executionKey: dispatch.executionKey,
    attempt: 2,
    at,
    error: { code: "uncertain", message: "Unfinished receipt." },
    logs: [],
  });

  expect(terminal.state.nodeRuns[0]).toMatchObject({
    status: "failed",
    inputView: retried.state.nodeRuns[0]?.inputView,
  });
});

test("input cap counts UTF-8 JSON bytes and stores no partial value above 16 KiB", () => {
  const graph = codeGraph();
  const boundary = { subject: "x".repeat(16 * 1024 - outputBytes({ subject: "" })) };
  expect(outputBytes(boundary)).toBe(16 * 1024);
  expect(start(graph, boundary).state.nodeRuns[0]?.inputView).toEqual({
    state: "available",
    value: boundary,
  });

  const oversized = { subject: `${boundary.subject}💥` };
  const captured = start(graph, oversized);
  expect(captured.state.nodeRuns[0]?.inputView).toEqual({
    state: "truncated",
    bytes: 16 * 1024 + 4,
  });
  expect(onlyDispatch(captured).spec).toMatchObject({ input: oversized });
  expect(succeed(graph, captured).state.nodeRuns[0]?.inputView).toEqual({
    state: "truncated",
    bytes: outputBytes(oversized),
  });
});

test("redispatch and rate-limit admission preserve metadata and historical omission", () => {
  const graph = codeGraph();
  const first = start(graph, { subject: "saved" });
  const dispatch = onlyDispatch(first);
  expect(first.state.nodeRuns[0]?.inputView).toEqual({
    state: "available",
    value: { subject: "saved" },
  });

  const resumed = step(graph, initialState("run", { subject: "saved" }, first.state.nodeRuns), {
    kind: "run_started",
    at,
  });

  expect(resumed.state.nodeRuns[0]?.inputView).toEqual(first.state.nodeRuns[0]?.inputView);
  expect(dispatches(resumed.effects)).toEqual([dispatch]);
  const retryAt = "2026-10-20T00:00:01.000Z";

  const limited = step(graph, first.state, {
    kind: "rate_limited",
    executionKey: dispatch.executionKey,
    attempt: 1,
    retryAt,
    at,
  });

  expect(limited.state.nodeRuns[0]?.inputView).toEqual(first.state.nodeRuns[0]?.inputView);
  const due = step(graph, limited.state, { kind: "retry_due", at: retryAt });
  expect(due.state.nodeRuns[0]).toMatchObject({
    attempt: 1,
    inputView: first.state.nodeRuns[0]?.inputView,
  });

  const historical = structuredClone(first.state.nodeRuns);

  for (const run of historical) {
    delete run.inputView;
  }

  const old = step(graph, initialState("run", { subject: "saved" }, historical), {
    kind: "run_started",
    at,
  });

  expect(old.state.nodeRuns[0]).not.toHaveProperty("inputView");
  expect(dispatches(old.effects)).toEqual([dispatch]);
});

test("cancel and pre-dispatch validation failures retain the previous attempt input", () => {
  const graph = codeGraph();
  const first = start(graph, { subject: "saved" });
  const requested = step(graph, first.state, { kind: "cancel_requested", at });
  const key = onlyDispatch(first).executionKey;

  const cancelled = step(graph, requested.state, {
    kind: "execution_failed",
    executionKey: key,
    attempt: 1,
    at,
    error: { code: "cancelled", message: "Cancelled before the step started." },
    logs: [],
  });

  expect(cancelled.state.nodeRuns[0]).toEqual({
    key,
    status: "cancelled",
    attempt: 1,
    maxAttempts: nodeOf(graph, "code").retry.attempts,
    startedAt: at,
    endedAt: at,
    receipt: "finished",
    inputView: first.state.nodeRuns[0]?.inputView,
  });

  const invalid = step(graph, initialState("run", {}, first.state.nodeRuns), {
    kind: "run_started",
    at,
  });

  expect(invalid.state.nodeRuns[0]).toMatchObject({
    status: "failed",
    inputView: first.state.nodeRuns[0]?.inputView,
  });
  expect(dispatches(invalid.effects)).toEqual([]);
});

test("capture excludes command environment and runtime-declared secrets", () => {
  const secret = "synthetic-secret-marker";

  const graph = commandGraph(["echo", secret], { env: { PRIVATE_TOKEN: secret }, stdin: secret });

  graph.meta.secrets = ["PRIVATE_TOKEN"];
  const command = start(graph);
  expect(onlyDispatch(command).spec).toMatchObject({ env: { PRIVATE_TOKEN: secret } });
  expect(command.state.nodeRuns[0]).not.toHaveProperty("inputView");
  expect(JSON.stringify(command.state.nodeRuns)).not.toContain(secret);

  const code = codeGraph();
  code.meta.secrets = ["PRIVATE_TOKEN"];
  const input: Json = { subject: "safe", PRIVATE_TOKEN: secret };
  const recorded = start(code, input);
  expect(recorded.state.nodeRuns[0]?.inputView).toEqual({
    state: "available",
    value: { subject: "safe" },
  });
  expect(JSON.stringify(recorded.state.nodeRuns)).not.toContain(secret);
});
