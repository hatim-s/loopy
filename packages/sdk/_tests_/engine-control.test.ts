import { expect, test } from "bun:test";
import { validateGraph } from "@loopy/core";
import { initialState, step } from "@loopy/core/engine";
import {
  at,
  complete,
  dispatches,
  failed,
  start,
} from "../../core/_tests_/fixtures/engine-control";
import {
  and,
  branch,
  exists,
  fail,
  finally_,
  format,
  gt,
  in_,
  loopy,
  map,
  now,
  parallel,
  random,
  rescue,
  sh,
  size,
  sleep,
  switch_,
  uuid,
  wait,
} from "../src/graph";

test("branch and switch run only selected arms and resolve joined nested values", () => {
  const graph = loopy("selected", {
    input: { pick: "string", values: "string[]" },
    run: ({ input }) => {
      const chosen = branch(
        and(
          exists(input.get("pick")),
          gt(size(input.get("values")), 0),
          in_(input.get("pick"), ["yes"]),
        ),
        {
          yes: () =>
            switch_(input.get("pick"), {
              yes: () => ({ nested: { value: format("{pick}!", { pick: input.get("pick") }) } }),
              default: () => fail("wrong default"),
            }),
          no: () => fail("wrong branch"),
        },
      );

      return { chosen, nested: [chosen] };
    },
  });

  const result = start(graph, { pick: "yes", values: ["x"] });
  expect(result.state.phase).toEqual({
    kind: "finished",
    outcome: {
      status: "succeeded",
      output: { chosen: { nested: { value: "yes!" } }, nested: [{ nested: { value: "yes!" } }] },
    },
  });
  expect(
    result.state.nodeRuns.some(
      (run) => graph.nodes.find((node) => node.id === run.key.nodeId)?.kind === "fail",
    ),
  ).toBe(false);
});

test("nested maps persist ordered scopes and reconstruct item/index and ancestor refs", () => {
  const graph = loopy("nested-map", {
    input: { outer: "string[]", inner: "string[]" },
    run: ({ input }) =>
      map(
        input.get("outer"),
        (outer, index) => {
          const prefix = format("{index}:{outer}", { index, outer });

          return map(
            input.get("inner"),
            (inner, innerIndex) =>
              sh([format("{prefix}/{innerIndex}:{inner}", { prefix, innerIndex, inner })]).get(
                "stdout",
              ),
            { concurrency: 1, onError: "fail" },
          );
        },
        { concurrency: 1, onError: "fail" },
      ),
  });

  let result = start(graph, { outer: ["a", "b"], inner: ["x", "y"] });

  for (const text of ["0:a/0:x", "0:a/1:y", "1:b/0:x", "1:b/1:y"]) {
    const dispatch = dispatches(result.effects)[0];
    expect(dispatch?.spec).toMatchObject({ argv: [text] });

    if (!dispatch) {
      throw new Error("Missing map dispatch");
    }

    expect(dispatch.executionKey.scope).toHaveLength(2);

    const rehydrated = step(
      graph,
      initialState("run", { outer: ["a", "b"], inner: ["x", "y"] }, result.state.nodeRuns),
      { kind: "run_started", at },
    );

    expect(dispatches(rehydrated.effects)).toEqual([dispatch]);
    result = complete(graph, rehydrated.state, dispatch.executionKey, text);
  }

  expect(result.state.phase).toMatchObject({
    kind: "finished",
    outcome: {
      output: [
        ["0:a/0:x", "0:a/1:y"],
        ["1:b/0:x", "1:b/1:y"],
      ],
    },
  });
  expect(
    result.state.nodeRuns.filter(
      (run) =>
        run.key.scope.length === 2 &&
        graph.nodes.find((node) => node.id === run.key.nodeId)?.kind === "command",
    ),
  ).toHaveLength(4);
});

test("a large recovered map preserves order and fences completions with a different scope", () => {
  const graph = loopy("large-map", {
    input: { items: "string[]" },
    run: ({ input }) =>
      map(input.get("items"), (item) => sh(["echo", item]).get("stdout"), {
        concurrency: 80,
        onError: "fail",
      }),
  });

  const items = Array.from(Array(80).keys(), String);
  const first = start(graph, { items });
  const work = dispatches(first.effects);
  expect(work).toHaveLength(items.length);
  const key = work[0]?.executionKey;

  if (!key) {
    throw new Error("Expected a scoped dispatch.");
  }

  const stale = { ...key, scope: [{ nodeId: key.nodeId, index: 0 }] };
  const ignored = complete(graph, first.state, stale, "wrong scope");
  expect(ignored.effects).toEqual([]);
  expect(ignored.state).toEqual(first.state);
  let state = initialState("run", { items }, first.state.nodeRuns);

  for (const { executionKey } of work.reverse()) {
    state = complete(graph, state, executionKey, String(executionKey.scope[0]?.index)).state;
  }

  expect(state.phase).toEqual({
    kind: "finished",
    outcome: { status: "succeeded", output: items },
  });
  expect(first.state.nodeRuns.every((node) => node.status === "running")).toBe(true);
  expect(state).not.toHaveProperty("positions");
});

test("map bounds concurrency, fences scoped retries and collects failures in input order", () => {
  const graph = loopy("collect", {
    input: { items: "string[]" },
    run: ({ input }) =>
      map(input.get("items"), (item) => sh([item], { retry: { attempts: 2 } }).get("stdout"), {
        concurrency: 2,
        onError: "collect",
      }),
  });

  const first = start(graph, { items: ["a", "b", "c"] });
  const [a, b] = dispatches(first.effects);

  if (!a || !b) {
    throw new Error("Missing initial map dispatches");
  }

  expect(dispatches(first.effects)).toHaveLength(2);
  const retry = failed(graph, first.state, b.executionKey);
  expect(dispatches(retry.effects)).toHaveLength(0);
  const doneA = complete(graph, retry.state, a.executionKey, "a");
  const c = dispatches(doneA.effects)[0];

  if (!c) {
    throw new Error("Missing replacement map dispatch");
  }

  expect(c.spec).toMatchObject({ argv: ["c"] });
  const doneC = complete(graph, doneA.state, c.executionKey, "c");
  const due = step(graph, doneC.state, { kind: "retry_due", at: "2026-10-20T00:00:01.000Z" });
  expect(dispatches(due.effects)).toMatchObject([{ executionKey: b.executionKey, attempt: 2 }]);
  expect(complete(graph, due.state, b.executionKey, "stale", 1).effects).toEqual([]);
  const result = failed(graph, due.state, b.executionKey, 2);
  expect(result.state.phase).toMatchObject({
    kind: "finished",
    outcome: {
      output: [
        { ok: true, value: "a" },
        { ok: false, error: { message: "broken", code: "execution" } },
        { ok: true, value: "c" },
      ],
    },
  });
});

test("a map continues to its next node whatever order its edges are listed in", () => {
  const built = loopy("map-then", {
    input: { items: "string[]" },
    run: ({ input }) => {
      const items = map(input.get("items"), (item) => format("item {item}", { item }), {
        concurrency: 2,
        onError: "fail",
      });

      return parallel({ items: () => items, time: now });
    },
  });

  const owner = built.nodes.find((node) => node.kind === "map")?.id;

  const backEdge = (edge: (typeof built.edges)[number]) =>
    edge.kind === "join" && edge.to === owner;

  const graph = {
    ...built,
    edges: [...built.edges.filter(backEdge), ...built.edges.filter((edge) => !backEdge(edge))],
  };

  expect(graph.edges.some(backEdge)).toBe(true);
  expect(validateGraph(graph)).toEqual([]);
  expect(start(graph, { items: ["a", "b"] }).state.phase).toMatchObject({
    kind: "finished",
    outcome: { status: "succeeded", output: { items: ["item a", "item b"], time: at } },
  });
});

test("parallel joins out of order completions without dispatching running siblings twice", () => {
  const graph = loopy("parallel", {
    input: {},
    run: () =>
      parallel({
        left: () => sh(["left"]).get("stdout"),
        right: () => sh(["right"]).get("stdout"),
      }),
  });

  const first = start(graph);
  const [left, right] = dispatches(first.effects);

  if (!left || !right) {
    throw new Error("Missing parallel dispatches");
  }

  const doneRight = complete(graph, first.state, right.executionKey, "R");
  expect(dispatches(doneRight.effects)).toHaveLength(0);
  const done = complete(graph, doneRight.state, left.executionKey, "L");
  expect(done.state.phase).toMatchObject({
    kind: "finished",
    outcome: { output: { left: "L", right: "R" } },
  });
});

test("finally persists cleanup once and rescue retains failed child diagnostics", () => {
  const graph = loopy("unwind", {
    input: {},
    run: () =>
      rescue(
        () =>
          finally_(
            () => sh(["body"], { retry: { attempts: 1 } }),
            () => sh(["cleanup"]),
          ),
        (error) =>
          format("caught:{code}:{message}", {
            code: error.get("code"),
            message: error.get("message"),
          }),
      ),
  });

  const first = start(graph);
  const body = dispatches(first.effects)[0];

  if (!body) {
    throw new Error("Missing body dispatch");
  }

  const failure = failed(graph, first.state, body.executionKey);
  const cleanup = dispatches(failure.effects)[0];
  expect(cleanup?.spec).toMatchObject({ argv: ["cleanup"] });

  if (!cleanup) {
    throw new Error("Missing cleanup dispatch");
  }

  const resumed = step(graph, initialState("run", {}, failure.state.nodeRuns), {
    kind: "run_started",
    at,
  });

  expect(dispatches(resumed.effects)).toEqual([cleanup]);
  const result = complete(graph, resumed.state, cleanup.executionKey, "clean");
  expect(result.state.phase).toMatchObject({
    kind: "finished",
    outcome: { status: "succeeded", output: "caught:execution:broken" },
  });
  expect(result.state.nodeRuns.filter((run) => run.status === "failed")).toHaveLength(2);
});

test("sleep and wait persist deadlines, scoped identity, and resume without duplicate registration", () => {
  const graph = loopy("waits", {
    input: { items: "string[]" },
    run: ({ input }) =>
      map(
        input.get("items"),
        () => {
          sleep("1s");

          return wait("approve", { timeout: "2s", payload: { kind: "value", type: "boolean" } });
        },
        { concurrency: 2, onError: "collect" },
      ),
  });

  const first = start(graph, { items: ["a", "b"] });
  expect(first.effects).toContainEqual({ kind: "suspend_run", wakeAt: "2026-10-20T00:00:01.000Z" });

  const second = step(graph, initialState("run", { items: ["a", "b"] }, first.state.nodeRuns), {
    kind: "run_started",
    at: "2026-10-20T00:00:01.000Z",
  });

  const registrations = second.effects.filter((effect) => effect.kind === "register_wait");
  expect(registrations).toHaveLength(2);
  expect(
    new Set(registrations.map((effect) => JSON.stringify(effect.executionKey.scope))).size,
  ).toBe(2);

  const resumed = step(graph, initialState("run", { items: ["a", "b"] }, second.state.nodeRuns), {
    kind: "run_started",
    at: "2026-10-20T00:00:02.000Z",
  });

  expect(resumed.effects.some((effect) => effect.kind === "register_wait")).toBe(false);
  const expired = step(graph, resumed.state, { kind: "retry_due", at: "2026-10-20T00:00:03.000Z" });
  expect(expired.state.phase).toMatchObject({
    kind: "finished",
    outcome: { status: "succeeded", output: [{ ok: false }, { ok: false }] },
  });
});

test("entropy is supplied by host and persisted values survive rehydration", () => {
  const graph = loopy("values", {
    input: {},
    run: () => parallel({ time: now, id: uuid, value: random }),
  });

  let result = start(graph);
  const samples = result.effects.filter((effect) => effect.kind === "sample");
  expect(samples).toHaveLength(2);

  for (const sample of samples) {
    result = step(graph, result.state, {
      kind: "value_sampled",
      executionKey: sample.executionKey,
      sample:
        sample.valueKind === "uuid"
          ? { valueKind: "uuid", value: "12345678-1234-4123-8123-123456789abc" }
          : { valueKind: "random", value: 0.25 },
      at: "2026-10-20T00:00:10.000Z",
    });
  }

  const rehydrated = step(graph, initialState("run", {}, result.state.nodeRuns), {
    kind: "run_started",
    at: "2026-10-21T00:00:00.000Z",
  });

  expect(rehydrated.effects.some((effect) => effect.kind === "sample")).toBe(false);
  expect(rehydrated.state.phase).toMatchObject({
    kind: "finished",
    outcome: { output: { time: at, id: "12345678-1234-4123-8123-123456789abc", value: 0.25 } },
  });
});

for (const sample of [
  { valueKind: "random", value: 2 },
  { valueKind: "random", value: -0.5 },
  { valueKind: "uuid", value: "not-a-uuid" },
] as const) {
  test(`a ${sample.valueKind} sample of ${sample.value} fails its node`, () => {
    const graph = loopy("sample", {
      input: {},
      run: () => (sample.valueKind === "uuid" ? uuid() : random()),
    });

    const started = start(graph);
    const effect = started.effects.find((candidate) => candidate.kind === "sample");

    if (effect?.kind !== "sample") {
      throw new Error("Expected a sample effect.");
    }

    const result = step(graph, started.state, {
      kind: "value_sampled",
      executionKey: effect.executionKey,
      sample,
      at: "2026-10-20T00:00:10.000Z",
    });

    expect(result.state.phase).toEqual({
      kind: "finished",
      outcome: { status: "failed", error: `Invalid ${sample.valueKind} sample.` },
    });
  });
}

test("command argv expands string arrays while preserving spaces within each argument", () => {
  const graph = loopy("argv", {
    input: { paths: "string[]" },
    run: ({ input }) => sh(["import", input.get("paths"), "--last"]),
  });

  expect(dispatches(start(graph, { paths: ["a b", "c,d", ""] }).effects)[0]?.spec).toMatchObject({
    argv: ["import", "a b", "c,d", "", "--last"],
  });
  expect(dispatches(start(graph, { paths: [] }).effects)[0]?.spec).toMatchObject({
    argv: ["import", "--last"],
  });
  expect(start(graph, { paths: ["a", 2] }).state.phase).toMatchObject({
    kind: "finished",
    outcome: { status: "failed", error: "Command argument arrays must contain only strings." },
  });
});
