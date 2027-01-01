import { expect, test } from "bun:test";
import {
  formatNodeId,
  graphSchema,
  type Node,
  nodeIdParts,
  nodeSchema,
  outputSchema,
  refId,
  validateGraph,
} from "../src";
import { decode } from "./fixtures/decode";
import { approveDemoGraph, nodeOf } from "./fixtures/graphs";

for (const name of ["__proto__", "constructor", "prototype"]) {
  test(`validation reports reserved names even on a graph built in memory with ${name}`, () => {
    const code = nodeOf(approveDemoGraph, "code");
    const join = nodeOf(approveDemoGraph, "join");
    const wait = nodeOf(approveDemoGraph, "wait");
    const { id, scope, arms } = nodeOf(approveDemoGraph, "branch");
    const control = { id, scope, label: null };
    const record = { kind: "record", fields: { [name]: "number" } } as const;

    const invalid: Node[] = [
      { ...code, label: name },
      { ...code, in: { [name]: 1 } },
      { ...code, out: record },
      { ...wait, payload: record },
      { ...join, result: { kind: "value", value: { [name]: 1 } } },
      { ...control, kind: "parallel", branches: { [name]: arms.yes, b: arms.no } },
      {
        ...control,
        kind: "switch",
        on: { ref: refId("input"), path: [] },
        cases: { [name]: arms.yes },
        default: arms.no,
      },
    ];

    for (const node of invalid) {
      const nodes = approveDemoGraph.nodes.map((old) => (old.id === node.id ? node : old));
      expect(validateGraph({ ...approveDemoGraph, nodes })).toContainEqual({
        code: "reserved_name",
        node: node.id,
        message: `Label "${name}" is reserved`,
      });
    }

    for (const key of [name, `${name}?`]) {
      expect(validateGraph({ ...approveDemoGraph, input: { [key]: "string" } })).toContainEqual({
        code: "reserved_name",
        node: null,
        message: `Label "${key}" is reserved`,
      });
    }
  });

  for (const label of [name, `${name}?`]) {
    test(`wire decoding rejects ${label} before the key can be dropped`, () => {
      const base = { id: "node", label: null, scope: null };
      const fields = { [label]: "number" };
      const record = { kind: "record", fields };

      for (const node of [
        { ...base, kind: "uuid", label },
        { ...base, kind: "parallel", branches: { [label]: "arm" } },
        {
          ...base,
          kind: "switch",
          on: { ref: "input", path: [] },
          cases: { [label]: "arm" },
          default: null,
        },
        { ...base, kind: "wait", timeout: null, payload: record },
        { ...base, kind: "join", result: { kind: "value", value: { [label]: 1 } } },
      ]) {
        expect(() => decode(nodeSchema)(node)).toThrow("Reserved graph names");
      }

      expect(() => decode(graphSchema)({ ...approveDemoGraph, input: fields })).toThrow(
        "Reserved graph names",
      );
      expect(() => decode(outputSchema)(record)).toThrow("Reserved graph names");
    });
  }
}

test("node id readers recover the subgraph path and local name the builder wrote", () => {
  expect(nodeIdParts(formatNodeId(7, ["deploy", "check"], "lint"))).toEqual({
    local: "deploy/check/lint",
    path: "deploy/check",
  });
  expect(nodeIdParts(formatNodeId(0, [], "draft"))).toEqual({ local: "draft", path: "" });
});
