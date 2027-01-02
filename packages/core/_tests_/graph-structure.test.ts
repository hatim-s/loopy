import { expect, test } from "bun:test";
import * as core from "../src";
import { type DiagnosticCode, executionKeyString, type Graph, validateGraph } from "../src";
import { decode } from "./fixtures/decode";
import {
  approveDemoGraph,
  diagnosticCodes,
  mapGraph,
  nodeOf,
  numericControlGraph,
  reference,
  rescueGraph,
} from "./fixtures/graphs";

test("approve-demo is the canonical JSON graph for the builder", () => {
  expect(decode(core.graphSchema)(JSON.parse(JSON.stringify(approveDemoGraph)))).toEqual(
    approveDemoGraph,
  );
  expect(validateGraph(approveDemoGraph)).toEqual([]);
});

test("execution timeouts are whole positive milliseconds from graph validation onward", () => {
  const command = nodeOf(approveDemoGraph, "command");
  const code = nodeOf(approveDemoGraph, "code");

  const withTimeout = (timeout: core.Duration) => [
    { ...code, timeout },
    { ...command, options: { ...command.options, timeout } },
  ];

  for (const timeout of [0, "0s", 1.5, "0.0001s"] as const) {
    for (const node of withTimeout(timeout)) {
      expect(() => decode(core.nodeSchema)(node)).toThrow("at least 1 ms in whole milliseconds");
    }
  }

  for (const timeout of [1500, "1.5s"] as const) {
    expect(withTimeout(timeout).map((node) => decode(core.nodeSchema)(node))).toEqual(
      withTimeout(timeout),
    );
  }

  const spec = { kind: "code" as const, bundleHash: "a".repeat(64), input: {}, timeoutMs: 1500 };
  expect(decode(core.executionSpecSchema)(spec)).toEqual(spec);

  for (const timeoutMs of [0, 1.5]) {
    expect(() => decode(core.executionSpecSchema)({ ...spec, timeoutMs })).toThrow();
  }
});

const id = decode(core.nodeIdSchema);

function broken(
  code: DiagnosticCode,
  change: (graph: Graph) => void,
  ...related: DiagnosticCode[]
) {
  test(`graph validation reports ${code}`, () => {
    const graph = structuredClone(approveDemoGraph);
    change(graph);
    expect(diagnosticCodes(graph)).toEqual([code, ...related]);
  });
}

broken("duplicate_node", (graph) => {
  graph.nodes.push(nodeOf(graph, "code"));
});

broken("missing_endpoint", (graph) => {
  graph.edges.push({ from: graph.entry, to: id("missing"), kind: "next" });
});

broken("missing_entry", (graph) => {
  graph.entry = id("missing");
});

broken("unresolved_ref", (graph) => {
  graph.outputs = reference("missing");
});

broken("out_of_scope_ref", (graph) => {
  graph.outputs = reference("5:apply");
});

broken("predicate_type", (graph) => {
  nodeOf(graph, "branch").predicate = {
    op: "eq",
    left: reference("2:approve", "approved"),
    right: "true",
  };
});

broken("invalid_size", (graph) => {
  nodeOf(graph, "branch").predicate = {
    op: "exists",
    value: { ...reference("2:approve"), size: true },
  };
});

broken(
  "missing_arm",
  (graph) => {
    nodeOf(graph, "branch").arms.no = id("missing");
  },
  "invalid_scope",
);

broken("invalid_scope", (graph) => {
  nodeOf(graph, "fail").scope = null;
});

test("graph validation reports cycle", () => {
  const graph = structuredClone(approveDemoGraph);
  graph.edges.push({
    from: id("8:join"),
    to: graph.entry,
    kind: "next",
  });

  // A back edge is also a second continuation for its source.
  expect(diagnosticCodes(graph)).toEqual(["invalid_scope", "cycle"]);
});

test("execution identity escapes delimiters and distinguishes runs and iteration paths", () => {
  const nodeId = id("a/b");

  const keys: core.ExecutionKey[] = [
    { runId: "run", nodeId, scope: [] },
    { runId: "run/other", nodeId, scope: [] },
    { runId: "run", nodeId, scope: [{ nodeId, index: 1 }] },
    { runId: "run", nodeId, scope: [{ nodeId, index: 11 }] },
    {
      runId: "run",
      nodeId,
      scope: [
        { nodeId, index: 1 },
        { nodeId, index: 1 },
      ],
    },
    { runId: "run", nodeId: id('a/b"/[1]'), scope: [] },
  ];

  expect(new Set(keys.map(executionKeyString)).size).toBe(keys.length);

  for (const key of keys) {
    expect(keys.filter((other) => core.sameExecution(key, structuredClone(other)))).toEqual([key]);
  }
});

test("strict value boundaries reject malformed refs instead of accepting them as literals", () => {
  for (const value of [
    { ref: "draft", path: [], extra: true },
    { ref: "draft", path: [1] },
    { ref: "draft" },
    { ref: 1, path: [] },
    { nested: { ref: "draft", path: [], size: true } },
  ]) {
    expect(() => decode(core.valueSchema)(value)).toThrow();
  }

  expect(decode(core.valueSchema)({ nested: { ref: "draft", path: [] } })).toEqual({
    nested: { ref: "draft", path: [] },
  });
});

test("map bindings stay inside the body and only scope joins can iterate", () => {
  expect(validateGraph(mapGraph)).toEqual([]);
  expect(diagnosticCodes({ ...mapGraph, outputs: reference("item") })).toEqual([
    "out_of_scope_ref",
  ]);

  const badScope = structuredClone(mapGraph);
  nodeOf(badScope, "format").scope = null;
  expect(diagnosticCodes(badScope)).toContain("invalid_scope");

  const badCycle = structuredClone(mapGraph);
  badCycle.edges = badCycle.edges.map((edge) => ({ ...edge, kind: "next" }));
  expect(diagnosticCodes(badCycle)).toEqual(["invalid_scope", "cycle"]);
});

test("parallel siblings cannot consume one another's results", () => {
  const graph = numericControlGraph("parallel");
  nodeOf(graph, "join", "no").result = { kind: "value", value: reference("yes") };
  expect(diagnosticCodes(graph)).toEqual(["out_of_scope_ref"]);
});

test("rescue error binding is visible only to the handler", () => {
  const graph = rescueGraph();
  expect(validateGraph(graph)).toEqual([]);
  nodeOf(graph, "fail").message = reference("rescue:error", "message");
  expect(diagnosticCodes(graph)).toEqual(["out_of_scope_ref"]);
});

test("scope bindings cannot shadow node outputs, input, or one another", () => {
  const graph = structuredClone(mapGraph);
  nodeOf(graph, "format").values = { value: "item" };
  const map = nodeOf(graph, "map");

  for (const name of ["end", "input", "item"]) {
    map.index = core.refId(name);
    expect(diagnosticCodes(graph)).toEqual(["duplicate_ref"]);
  }
});

test("a map body cannot consume its enclosing map output", () => {
  const graph = structuredClone(mapGraph);
  nodeOf(graph, "join").result = { kind: "value", value: reference("map") };
  expect(diagnosticCodes(graph)).toEqual(["out_of_scope_ref"]);
});

test("an unreachable component can have a cycle or lead to a reachable node", () => {
  const graph = structuredClone(approveDemoGraph);
  const orphan = id("orphan");
  graph.nodes.push({ id: orphan, kind: "uuid", label: null, scope: null });

  expect(validateGraph(graph)).toMatchObject([{ code: "invalid_scope", node: orphan }]);
  graph.edges.push({ from: orphan, to: orphan, kind: "next" });
  expect(diagnosticCodes(graph)).toEqual(["invalid_scope", "cycle"]);
  graph.edges.pop();
  graph.edges.push({ from: orphan, to: graph.entry, kind: "next" });
  expect(diagnosticCodes(graph)).toEqual(["invalid_scope"]);
});

test("a second distinct continuation is invalid", () => {
  const graph = structuredClone(approveDemoGraph);
  const sibling = id("sibling");
  graph.nodes.push({ id: sibling, kind: "uuid", label: null, scope: null });
  graph.edges.push({ from: graph.entry, to: sibling, kind: "next" });

  expect(validateGraph(graph)).toEqual([
    {
      code: "invalid_scope",
      node: graph.entry,
      message: "A node must continue to exactly one next node.",
    },
  ]);
});

test("outside edges cannot enter an arm or its join", () => {
  for (const target of ["5:apply", "6:join"]) {
    const graph = structuredClone(approveDemoGraph);
    graph.edges.push({ from: graph.entry, to: id(target), kind: "next" });
    expect(diagnosticCodes(graph)).toContain("invalid_scope");
  }
});

test("sibling arm edges cannot grant reference visibility", () => {
  const graph = structuredClone(approveDemoGraph);
  const from = nodeOf(graph, "format").id;
  const fail = nodeOf(graph, "fail");
  fail.message = reference(from);
  graph.edges.push({ from, to: fail.id, kind: "next" });
  const codes = diagnosticCodes(graph);
  expect(codes).toContain("invalid_scope");
  expect(codes).toContain("out_of_scope_ref");
});
