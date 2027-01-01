import { expect, test } from "bun:test";
import type { ExecutionError, ExecutionKey, Graph } from "@loopy/core";
import { type EngineState, initialState, step } from "@loopy/core/engine";
import {
  at,
  complete,
  dispatches,
  failed,
  onlyDispatch,
  start,
} from "../../core/_tests_/fixtures/engine-control";
import { finally_, loopy, rescue, sh, wait } from "../src/graph";

const UNCERTAIN: ExecutionError = { code: "uncertain", message: "Cancelled while running." };

function cancel(graph: Graph, state: EngineState) {
  return step(graph, state, { kind: "cancel_requested", at });
}

function stopped(graph: Graph, state: EngineState, key: ExecutionKey, error = UNCERTAIN) {
  return step(graph, state, {
    kind: "execution_failed",
    executionKey: key,
    attempt: 1,
    at,
    error,
    logs: [],
  });
}

const withCleanup = loopy("cleanup", {
  input: {},
  run: () =>
    finally_(
      () => sh(["long"], { retry: { attempts: 3 } }),
      () => sh(["cleanup"]),
    ),
});

test("cancel stops a running step before its finally cleanup, never retries it and ends cancelled", () => {
  const started = start(withCleanup);
  const body = onlyDispatch(started);
  const requested = cancel(withCleanup, started.state);

  // The step stays running until it settles, so cleanup cannot race it.
  expect(requested.effects).toEqual([
    {
      kind: "write_node_run",
      nodeRun: expect.objectContaining({ status: "running", cancelRequested: true }),
    },
    { kind: "abort", executionKey: body.executionKey, attempt: 1 },
  ]);
  expect(requested.state.phase.kind).toBe("active");
  // A second request while the attempt stops asks for nothing more.
  expect(cancel(withCleanup, requested.state).effects).toEqual([]);

  const settled = stopped(withCleanup, requested.state, body.executionKey);
  expect(settled.state.nodeRuns.find((run) => run.key.nodeId === body.executionKey.nodeId)).toEqual(
    expect.objectContaining({ status: "cancelled", error: UNCERTAIN, receipt: "finished" }),
  );
  expect(settled.effects.some((effect) => effect.kind === "suspend_run")).toBe(false);
  const cleanup = onlyDispatch(settled);
  expect(cleanup.spec).toMatchObject({ argv: ["cleanup"] });

  const done = complete(withCleanup, settled.state, cleanup.executionKey, "clean");
  expect(done.state.phase).toEqual({ kind: "finished", outcome: { status: "cancelled" } });
});

test("a host that restarts a cancelling run reconciles and aborts the flagged attempt", () => {
  const started = start(withCleanup);
  const body = onlyDispatch(started);
  const requested = cancel(withCleanup, started.state);

  const resumed = step(
    withCleanup,
    initialState("run", {}, requested.state.nodeRuns, { cancelling: true }),
    { kind: "run_started", at },
  );

  expect(onlyDispatch(resumed)).toEqual(body);
  expect(resumed.effects.at(-1)).toEqual({
    kind: "abort",
    executionKey: body.executionKey,
    attempt: 1,
  });
  expect(resumed.state.nodeRuns[0]).toMatchObject({ status: "running", cancelRequested: true });
});

test("a step that finishes before it stops keeps its result and the next step never starts", () => {
  const graph = loopy("sequence", {
    input: {},
    run: () => {
      sh(["first"]);

      return sh(["second"]);
    },
  });

  const started = start(graph);
  const first = onlyDispatch(started);
  const requested = cancel(graph, started.state);
  const done = complete(graph, requested.state, first.executionKey, "ran");

  expect(dispatches(done.effects)).toEqual([]);
  expect(done.state.nodeRuns.map((run) => run.status)).toEqual(["succeeded", "cancelled"]);
  expect(done.state.nodeRuns[0]).not.toHaveProperty("cancelRequested");
  expect(done.state.phase).toEqual({ kind: "finished", outcome: { status: "cancelled" } });
});

test("an attempt cancelled before it started records no error", () => {
  const graph = loopy("unstarted", { input: {}, run: () => sh(["never"]) });
  const started = start(graph);
  const attempt = onlyDispatch(started);
  const requested = cancel(graph, started.state);

  const done = stopped(graph, requested.state, attempt.executionKey, {
    code: "cancelled",
    message: "Cancelled before the step started.",
  });

  expect(done.state.nodeRuns[0]).toMatchObject({ status: "cancelled" });
  expect(done.state.nodeRuns[0]).not.toHaveProperty("error");
  expect(done.state.phase).toEqual({ kind: "finished", outcome: { status: "cancelled" } });
});

test("cancel stops a running rescue handler instead of reporting the body's failure", () => {
  const graph = loopy("rescued", {
    input: {},
    run: () =>
      rescue(
        () => sh(["body"], { retry: { attempts: 1 } }),
        () => sh(["handler"]),
      ),
  });

  const started = start(graph);
  const body = onlyDispatch(started);
  const failure = failed(graph, started.state, body.executionKey);
  const handler = onlyDispatch(failure);
  const requested = cancel(graph, failure.state);

  expect(requested.effects.at(-1)).toEqual({
    kind: "abort",
    executionKey: handler.executionKey,
    attempt: 1,
  });

  const done = stopped(graph, requested.state, handler.executionKey);
  expect(done.state.phase).toEqual({ kind: "finished", outcome: { status: "cancelled" } });
});

test("a cancelling run whose cleanup waits keeps its lease instead of suspending", () => {
  const graph = loopy("waiting-cleanup", {
    input: {},
    run: () =>
      finally_(
        () => sh(["body"]),
        () => wait("approve", { payload: { kind: "value", type: "boolean" } }),
      ),
  });

  const started = start(graph);
  const body = onlyDispatch(started);
  const requested = cancel(graph, started.state);
  const settled = stopped(graph, requested.state, body.executionKey);

  expect(settled.effects.some((effect) => effect.kind === "register_wait")).toBe(true);
  expect(settled.effects.some((effect) => effect.kind === "suspend_run")).toBe(false);
  expect(settled.state.phase.kind).toBe("active");
});

test("a rate-limited attempt is cancelled in the same turn while cancelling", () => {
  const graph = loopy("limited", { input: {}, run: () => sh(["limited"]) });
  const started = start(graph);
  const attempt = onlyDispatch(started);
  const requested = cancel(graph, started.state);

  const done = step(graph, requested.state, {
    kind: "rate_limited",
    executionKey: attempt.executionKey,
    attempt: 1,
    retryAt: "2026-10-20T01:00:00.000Z",
    at,
  });

  expect(done.state.nodeRuns[0]).toMatchObject({ status: "cancelled" });
  expect(done.state.phase).toEqual({ kind: "finished", outcome: { status: "cancelled" } });
});
