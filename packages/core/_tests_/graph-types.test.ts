import { expect, test } from "bun:test";
import {
  FIELD_TYPES,
  type Graph,
  graphSchema,
  graphTypeResolver,
  type Node,
  nodeSchema,
  type Predicate,
  predicateSchema,
  type Value,
  validateGraph,
} from "../src";
import { decode } from "./fixtures/decode";
import {
  approveDemoGraph,
  diagnosticCodes as errors,
  mapGraph,
  nodeOf,
  numericControlGraph,
  reference,
  rescueGraph,
} from "./fixtures/graphs";

const jsonRef = reference("input", "data");

function withPredicate(predicate: Predicate) {
  const graph = structuredClone(approveDemoGraph);
  graph.input = { "subject?": "string", data: "json" };
  nodeOf(graph, "branch").predicate = predicate;

  return graph;
}

test("size has a numeric comparison type and references must name declared fields", () => {
  const size = { ...reference("input", "subject"), size: true } as const;
  expect(validateGraph(withPredicate({ op: "gt", left: size, right: 0 }))).toEqual([]);
  const missing = reference("0:draft", "missing");
  expect(errors(withPredicate({ op: "eq", left: missing, right: 0 }))).toEqual(["unresolved_ref"]);
});

for (const op of ["lt", "lte", "gt", "gte"] as const) {
  test(`${op} requires matching numbers or matching strings`, () => {
    for (const [left, right] of [
      [jsonRef, 1],
      [1, jsonRef],
      [true, false],
      ["a", 1],
    ] as const) {
      expect(errors(withPredicate({ op, left, right }))).toEqual(["predicate_type"]);
    }

    expect(validateGraph(withPredicate({ op, left: "a", right: "b" }))).toEqual([]);
    expect(validateGraph(withPredicate({ op, left: 1, right: 2 }))).toEqual([]);
  });
}

test("size requires a string or array and in requires matching array elements", () => {
  const size: Predicate = { op: "gt", left: { ...jsonRef, size: true }, right: 0 };
  expect(errors(withPredicate(size))).toEqual(["invalid_size"]);

  for (const [left, right] of [
    [1, jsonRef],
    [jsonRef, [1]],
    [1, ["a"]],
    [1, "text"],
  ]) {
    const predicate = decode(predicateSchema)({ op: "in", left, right });
    expect(errors(withPredicate(predicate))).toEqual(["predicate_type"]);
  }

  expect(validateGraph(withPredicate({ op: "in", left: 1, right: [1, 2] }))).toEqual([]);
});

test("declared JSON supports equality, existence and null checks", () => {
  for (const predicate of [
    { op: "eq", left: jsonRef, right: jsonRef },
    { op: "ne", left: jsonRef, right: jsonRef },
    { op: "exists", value: jsonRef },
    { op: "isNull", value: jsonRef },
  ] satisfies Predicate[]) {
    expect(validateGraph(withPredicate(predicate))).toEqual([]);
  }
});

test("format rejects non-scalar literals and references", () => {
  const graph = structuredClone(approveDemoGraph);
  graph.input = { "subject?": "string", data: "json" };
  const format = nodeOf(graph, "format");

  for (const value of [reference("input"), jsonRef]) {
    format.values = { value };
    expect(errors(graph)).toEqual(["format_type"]);
  }

  for (const value of [null, [], {}]) {
    expect(() => decode(nodeSchema)({ ...format, values: { value } })).toThrow();
  }
});

test("map result types govern size and membership", () => {
  const graph = structuredClone(mapGraph);
  nodeOf(graph, "map").onError = "fail";
  nodeOf(graph, "join").result = { kind: "value", value: reference("body") };

  const tail = numericControlGraph();
  const check = nodeOf(tail, "branch", "check");
  graph.nodes.push(check, nodeOf(tail, "uuid", "pass"), nodeOf(tail, "uuid", "fail"));
  graph.edges.push({ from: graph.entry, to: check.id, kind: "next" });

  const right = reference("map");
  check.predicate = { op: "in", left: "value", right };
  expect(validateGraph(graph)).toEqual([]);
  check.predicate = { op: "in", left: 1, right };
  expect(errors(graph)).toEqual(["predicate_type"]);
  check.predicate = { op: "gt", left: { ...right, size: true }, right: 0 };
  expect(validateGraph(graph)).toEqual([]);
});

test("numeric branch results allow ordering and reject string equality", () => {
  const graph = numericControlGraph();
  expect(validateGraph(graph)).toEqual([]);
  nodeOf(graph, "branch", "check").predicate = {
    op: "eq",
    left: reference("branch"),
    right: "wrong",
  };
  expect(errors(graph)).toEqual(["predicate_type"]);
});

for (const kind of ["branch", "switch", "rescue"] as const) {
  test(`${kind} requires compatible arm results for numeric ordering`, () => {
    const graph = numericControlGraph(kind);
    expect(validateGraph(graph)).toEqual([]);
    nodeOf(graph, "join", "no").result = { kind: "value", value: "wrong" };
    expect(errors(graph)).toEqual(["predicate_type"]);
  });
}

test("finally uses the body result regardless of cleanup type", () => {
  const graph = numericControlGraph("finally");
  nodeOf(graph, "join", "no").result = { kind: "value", value: "cleanup" };
  expect(validateGraph(graph)).toEqual([]);
});

test("format accepts map items from a declared string array", () => {
  const graph = structuredClone(mapGraph);
  graph.input = { items: "string[]" };
  nodeOf(graph, "format").values = { value: reference("item") };
  expect(validateGraph(graph)).toEqual([]);
});

test("command refs use their declared output fields", () => {
  const graph = structuredClone(approveDemoGraph);
  nodeOf(graph, "command").out = { kind: "record", fields: { count: "number" } };
  const join = nodeOf(graph, "join", "6:join");
  join.result = { kind: "value", value: reference("5:apply", "count") };
  expect(validateGraph(graph)).toEqual([]);
  join.result = { kind: "value", value: reference("5:apply", "missing") };
  expect(errors(graph)).toEqual(["unresolved_ref"]);
});

function joinGraph(result: Extract<Node, { kind: "join" }>["result"]) {
  return decode(graphSchema)({
    ...numericControlGraph(),
    input: { count: "number" },
    entry: "join",
    nodes: [{ id: "join", kind: "join", scope: null, label: null, result }],
    edges: [],
  });
}

test("cyclic join field projections produce diagnostics without recursing forever", () => {
  const graph = joinGraph({ kind: "value", value: reference("join", "field") });
  expect(errors(graph)).toEqual(["unresolved_ref"]);
});

for (const [value, path] of [
  [42, []],
  [{ nested: { count: 1 } }, ["nested", "count"]],
  [{ nested: reference("input") }, ["nested", "count"]],
  [{ nested: { count: reference("input", "count") } }, ["nested", "count"]],
] satisfies [Value, string[]][]) {
  test(`format resolves join results through ${JSON.stringify(value)}`, () => {
    const graph = joinGraph({ kind: "value", value });

    const format = decode(nodeSchema)({
      id: "format",
      kind: "format",
      scope: null,
      label: null,
      template: "{n}",
      values: { n: reference("join", ...path) },
    });

    graph.nodes.push(format);
    graph.edges.push({ from: graph.entry, to: format.id, kind: "next" });
    expect(validateGraph(graph)).toEqual([]);
  });
}

for (const [yes, no, member] of [
  [[1], [2], 1],
  [["a"], ["b"], "a"],
  [[true], [false], true],
  [[1, "a"], [false, null], null],
  [[], [], null],
] satisfies [Value[], Value[], Value][]) {
  test(`literal array branch results preserve element types for ${JSON.stringify(yes)}`, () => {
    const graph = numericControlGraph();
    const result = reference("result");
    nodeOf(graph, "join", "yes").result = { kind: "value", value: yes };
    nodeOf(graph, "join", "no").result = { kind: "value", value: no };
    const check = nodeOf(graph, "branch", "check");
    check.predicate = { op: "gt", left: { ...result, size: true }, right: 0 };
    expect(validateGraph(graph)).toEqual([]);
    check.predicate = { op: "in", left: member, right: result };
    expect(errors(graph)).toEqual(member === null ? ["predicate_type"] : []);
  });
}

test("parallel result paths resolve each labelled arm through its join", () => {
  const graph = numericControlGraph("parallel");
  expect(validateGraph(graph)).toEqual([]);
  const resolve = graphTypeResolver(graph);
  expect(resolve({ ref: "branch", path: [] })).toBe("object");
  expect(resolve({ ref: "branch", path: ["a"] })).toBe("number");
  expect(resolve({ ref: "branch", path: ["missing"] })).toBeNull();
});

test("rescue error binding resolves the shared record fields", () => {
  const graph = rescueGraph();
  expect(validateGraph(graph)).toEqual([]);
  const resolve = graphTypeResolver(graph);

  expect(resolve({ ref: "rescue:error", path: ["message"] })).toBe("string");
  expect(resolve({ ref: "rescue:error", path: ["code"] })).toBe("string");
  expect(resolve({ ref: "rescue:error", path: ["data"] })).toBe("json");

  expect(resolve({ ref: "rescue:error", path: ["missing"] })).toBeNull();
});

for (const type of FIELD_TYPES) {
  test(`value output ${type} resolves without permitting scalar or array paths`, () => {
    const graph = structuredClone(approveDemoGraph);
    nodeOf(graph, "code").out = { kind: "value", type };
    nodeOf(graph, "format").values = {};
    expect(graphTypeResolver(graph)(reference("0:draft"))).toBe(type);

    for (const field of ["0", "length", "toString"]) {
      graph.outputs = reference("0:draft", field);
      expect(errors(graph)).toContain("unresolved_ref");
    }
  });
}

test("control unions reject paths that enter a scalar or array arm", () => {
  const graph = numericControlGraph();
  nodeOf(graph, "join", "yes").result = { kind: "value", value: { field: "value" } };
  nodeOf(graph, "branch", "check").predicate = {
    op: "exists",
    value: reference("branch", "field"),
  };
  expect(errors(graph)).toEqual(["unresolved_ref"]);
});

function failArm(graph: Graph, arm: "yes" | "no") {
  const target = nodeOf(graph, "join", arm);
  graph.nodes[graph.nodes.indexOf(target)] = {
    id: target.id,
    scope: graph.entry,
    label: null,
    kind: "fail",
    message: "oops",
  };
  graph.edges = graph.edges.filter((edge) => edge.from !== arm);
}

for (const kind of ["branch", "rescue"] as const) {
  test(`${kind} ignores a non-returning arm when resolving its result`, () => {
    const graph = numericControlGraph(kind);
    failArm(graph, "yes");
    expect(graphTypeResolver(graph)(reference("branch"))).toBe("number");
    expect(validateGraph(graph)).toEqual([]);
  });
}

test("a branch with no returning arms has an unresolved result reference", () => {
  const graph = numericControlGraph();
  failArm(graph, "yes");
  failArm(graph, "no");
  graph.nodes = graph.nodes.filter((node) => !["check", "pass", "fail"].includes(node.id));
  graph.edges = [{ from: graph.entry, to: nodeOf(graph, "join", "result").id, kind: "next" }];
  expect(graphTypeResolver(graph)(reference("branch"))).toBe("never");
  expect(errors(graph)).toEqual(["unresolved_ref"]);
});

for (const field of ["toString", "constructor", "__proto__"]) {
  test(`record paths require an own declaration for ${field}`, () => {
    const graph = structuredClone(approveDemoGraph);
    graph.outputs = reference("0:draft", field);
    expect(errors(graph)).toEqual(["unresolved_ref"]);

    for (const key of [field, `${field}?`]) {
      nodeOf(graph, "code").out = { kind: "record", fields: { [key]: "number" } };
      expect(graphTypeResolver(graph)(graph.outputs)).toBe("number");
    }
  });

  test(`parallel paths reject undeclared label ${field}`, () => {
    const graph = numericControlGraph("parallel");
    graph.outputs = reference("branch", field);
    Object.setPrototypeOf(nodeOf(graph, "parallel").branches, { [field]: "yes" });
    expect(errors(graph)).toEqual(["unresolved_ref"]);
  });
}

test("none joins resolve to never without a plumbing reference", () => {
  const graph = joinGraph({ kind: "none" });
  const ref = reference("join");
  expect(graphTypeResolver(graph)(ref)).toBe("never");
  expect(validateGraph(graph)).toEqual([]);
  graph.outputs = ref;
  expect(errors(graph)).toEqual(["unresolved_ref"]);
});
