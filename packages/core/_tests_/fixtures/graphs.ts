import { type Graph, graphSchema, type Node, refId, validateGraph } from "../../src";
import { decode } from "./decode";

export const reference = (id: string, ...path: string[]) => ({ ref: refId(id), path });

export function diagnosticCodes(graph: Graph) {
  return validateGraph(graph).map(({ code }) => code);
}

export function nodeOf<K extends Node["kind"]>(graph: Graph, kind: K, id?: string) {
  const node = graph.nodes.find(
    (node): node is Extract<Node, { kind: K }> =>
      node.kind === kind && (id === undefined || node.id === id),
  );

  if (!node) {
    throw new Error(`Missing ${kind} node '${id ?? ""}' in ${graph.name}.`);
  }

  return node;
}

// This fixture pins the builder's call-order ids and explicit scope joins.
export const approveDemoGraph = decode(graphSchema)({
  version: 1,
  meta: { description: null, schedule: null, secrets: [], mode: "sandbox", scope: "project" },
  name: "approve-demo",
  input: { "subject?": "string" },
  entry: "0:draft",
  outputs: { ref: "9:join", path: [] },
  nodes: [
    {
      id: "0:draft",
      kind: "code",
      label: "draft",
      scope: null,
      in: { subject: { ref: "input", path: ["subject"] } },
      out: { kind: "record", fields: { words: "number" } },
      module: { path: "./draft.ts", bundleHash: null },
      rateLimit: null,
      retry: { attempts: 3, retryOnExit: false },
      timeout: null,
    },
    { id: "1:log", kind: "log", label: null, scope: null, message: "Draft ready", data: null },
    {
      id: "2:approve",
      kind: "wait",
      label: "approve",
      scope: null,
      timeout: "1h",
      payload: { kind: "record", fields: { approved: "boolean" } },
    },
    {
      id: "3:branch",
      kind: "branch",
      label: null,
      scope: null,
      predicate: { op: "eq", left: { ref: "2:approve", path: ["approved"] }, right: true },
      arms: { yes: "4:format", no: "7:fail" },
    },
    {
      id: "4:format",
      kind: "format",
      label: null,
      scope: "3:branch",
      template: "{n} words",
      values: { n: { ref: "0:draft", path: ["words"] } },
    },
    {
      id: "5:apply",
      kind: "command",
      label: "apply",
      scope: "3:branch",
      key: "sh.exec",
      out: { kind: "record", fields: { stdout: "string", stderr: "string", exitCode: "number" } },
      argv: ["bun", "apply.ts", { ref: "4:format", path: [] }],
      flags: {},
      flagSpec: null,
      variants: {},
      options: { cwd: null, env: {}, stdin: null, timeout: null, maxOutputBytes: null },
      rateLimit: null,
      retry: { attempts: 3, retryOnExit: false },
      okExitCodes: [0],
      parse: null,
    },
    {
      id: "6:join",
      kind: "join",
      label: null,
      scope: "3:branch",
      result: { kind: "value", value: { ref: "5:apply", path: [] } },
    },
    { id: "7:fail", kind: "fail", label: null, scope: "3:branch", message: "Rejected" },
    {
      id: "8:join",
      kind: "join",
      label: null,
      scope: null,
      result: { kind: "value", value: { ref: "3:branch", path: [] } },
    },
    {
      id: "9:join",
      kind: "join",
      label: null,
      scope: null,
      result: {
        kind: "value",
        value: { draft: { ref: "0:draft", path: [] }, applied: { ref: "3:branch", path: [] } },
      },
    },
  ],
  edges: [
    { from: "0:draft", to: "1:log", kind: "next" },
    { from: "1:log", to: "2:approve", kind: "next" },
    { from: "2:approve", to: "3:branch", kind: "next" },
    { from: "4:format", to: "5:apply", kind: "next" },
    { from: "5:apply", to: "6:join", kind: "next" },
    { from: "6:join", to: "8:join", kind: "join" },
    { from: "8:join", to: "9:join", kind: "next" },
  ],
});

const meta = { description: null, schedule: null, secrets: [], mode: "sandbox", scope: "project" };

/** The graph the builder emits for `run: () => sh(argv, options)`. */
export function commandGraph(
  argv: string[],
  options: { env?: Record<string, string>; stdin?: string; retryOnExit?: boolean } = {},
) {
  return decode(graphSchema)({
    version: 1,
    meta,
    name: "command",
    input: {},
    entry: "0:sh.exec",
    outputs: { ref: "1:join", path: [] },
    nodes: [
      {
        id: "0:sh.exec",
        kind: "command",
        label: null,
        scope: null,
        key: "sh.exec",
        out: { kind: "record", fields: { stdout: "string", stderr: "string", exitCode: "number" } },
        argv,
        flags: {},
        flagSpec: null,
        variants: {},
        options: {
          cwd: null,
          env: options.env ?? {},
          stdin: options.stdin ?? null,
          timeout: null,
          maxOutputBytes: null,
        },
        rateLimit: null,
        retry: { attempts: 3, retryOnExit: options.retryOnExit ?? false },
        okExitCodes: [0],
        parse: null,
      },
      {
        id: "1:join",
        kind: "join",
        label: null,
        scope: null,
        result: { kind: "value", value: { ref: "0:sh.exec", path: [] } },
      },
    ],
    edges: [{ from: "0:sh.exec", to: "1:join", kind: "next" }],
  });
}

/** The graph the builder emits for `run: ({ input }) => input`. */
export function inputGraph(
  input: Graph["input"],
  inputValidation: NonNullable<Graph["inputValidation"]>,
) {
  return decode(graphSchema)({
    version: 1,
    meta,
    name: "input",
    input,
    inputValidation,
    entry: "0:join",
    outputs: { ref: "0:join", path: [] },
    nodes: [
      {
        id: "0:join",
        kind: "join",
        label: null,
        scope: null,
        result: { kind: "value", value: { ref: "input", path: [] } },
      },
    ],
    edges: [],
  });
}

export const mapGraph = decode(graphSchema)({
  version: 1,
  meta: { description: null, schedule: null, secrets: [], mode: "sandbox", scope: "project" },
  name: "map",
  input: { items: "json" },
  entry: "map",
  outputs: { ref: "map", path: [] },
  nodes: [
    {
      id: "map",
      kind: "map",
      scope: null,
      label: null,
      over: { ref: "input", path: ["items"] },
      body: "body",
      item: "item",
      index: "index",
      concurrency: 4,
      onError: "collect",
    },
    {
      id: "body",
      kind: "format",
      scope: "map",
      label: null,
      template: "{i}:{value}",
      values: { i: { ref: "index", path: [] }, value: "item" },
    },
    {
      id: "end",
      kind: "join",
      scope: "map",
      label: null,
      result: {
        kind: "value" as const,
        value: { value: { ref: "item", path: [] }, formatted: { ref: "body", path: [] } },
      },
    },
  ],
  edges: [
    { from: "body", to: "end", kind: "next" },
    { from: "end", to: "map", kind: "join" },
  ],
});

const controls = {
  branch: { predicate: { op: "eq", left: true, right: true }, arms: { yes: "yes", no: "no" } },
  switch: { on: reference("input", "choice"), cases: { yes: "yes" }, default: "no" },
  rescue: { body: "yes", handler: "no", error: "error" },
  finally: { body: "yes", cleanup: "no" },
  parallel: { branches: { a: "yes", b: "no" } },
};

export function numericControlGraph(kind: keyof typeof controls = "branch"): Graph {
  const value = kind === "parallel" ? reference("branch", "a") : reference("branch");

  return decode(graphSchema)({
    version: 1,
    meta,
    name: "derived-types",
    input: kind === "switch" ? { choice: "string" } : {},
    entry: "branch",
    outputs: null,
    nodes: [
      { id: "branch", kind, scope: null, label: null, ...controls[kind] },
      {
        id: "yes",
        kind: "join",
        scope: "branch",
        label: null,
        result: { kind: "value" as const, value: 1 },
      },
      {
        id: "no",
        kind: "join",
        scope: "branch",
        label: null,
        result: { kind: "value" as const, value: 2 },
      },
      {
        id: "result",
        kind: "join",
        scope: null,
        label: null,
        result: { kind: "value" as const, value },
      },
      {
        id: "check",
        kind: "branch",
        scope: null,
        label: null,
        predicate: { op: "gt", left: value, right: 0 },
        arms: { yes: "pass", no: "fail" },
      },
      { id: "pass", kind: "uuid", scope: "check", label: null },
      { id: "fail", kind: "uuid", scope: "check", label: null },
    ],
    edges: [
      { from: "yes", to: "result", kind: "join" },
      { from: "no", to: "result", kind: "join" },
      { from: "result", to: "check", kind: "next" },
    ],
  });
}

export function rescueGraph() {
  return decode(graphSchema)({
    version: 1,
    meta,
    input: {},
    name: "rescue",
    nodes: [
      {
        id: "rescue",
        kind: "rescue",
        scope: null,
        label: null,
        body: "body",
        handler: "handler",
        error: "rescue:error",
      },
      { id: "body", kind: "fail", scope: "rescue", label: null, message: "failed" },
      {
        id: "handler",
        kind: "format",
        scope: "rescue",
        label: null,
        template: "{message}:{code}",
        values: {
          message: { ref: "rescue:error", path: ["message"] },
          code: { ref: "rescue:error", path: ["code"] },
        },
      },
    ],
    entry: "rescue",
    outputs: null,
    edges: [],
  });
}
