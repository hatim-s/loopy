import { expect, test } from "bun:test";
import {
  decodeBoundary,
  type GraphView,
  graphViewSchema,
  type NodeRun,
  nodeRunSchema,
  type RunStatus,
  sourceArtifactSchema,
} from "@loopy/contract";
import { type GraphModel, graphDefinition, graphForRun } from "../src/lib/graph";
import { focusNodes } from "../src/lib/graph-focus";
import { graphGroups, layoutGraph } from "../src/lib/graph-layout";
import { predicateText } from "../src/lib/graph-text";
import { printOutline, sourceListing } from "../src/lib/outline";
import { nodeTally, runMarks } from "../src/lib/run-marks";
import { RELEASE, REVIEW, TRIAGE_V1, TRIAGE_V2 } from "./graph-fixtures";

const AT = "2026-10-19T10:00:00.000Z";

function record(
  nodeId: string,
  status: "succeeded" | "failed" | "running" | "skipped",
  index?: number,
) {
  const base = {
    key: {
      runId: "run-1",
      nodeId,
      scope: index === undefined ? [] : [{ nodeId: "4:map", index }],
    },
    attempt: 1,
    maxAttempts: 3,
    startedAt: AT,
    receipt: "started",
  };

  return decodeBoundary(nodeRunSchema)(
    status === "succeeded"
      ? { ...base, status, output: null, endedAt: AT }
      : status === "failed"
        ? { ...base, status, error: { code: "exit", message: "boom" }, endedAt: AT }
        : status === "skipped"
          ? { ...base, status, endedAt: AT }
          : { ...base, status },
  );
}

function liveGraph(graph: GraphView, nodeRuns: NodeRun[], status: RunStatus = "running") {
  return graphForRun(graphDefinition(graph), {
    nodeRuns,
    status,
    coverage: [{ scope: [], complete: true }],
  });
}

function states(model: GraphModel) {
  return Object.fromEntries(
    model.nodes.map((node) => [
      node.id,
      node.state.kind === "ran"
        ? node.state.status
        : node.state.kind === "idle"
          ? node.state.reason
          : node.state.kind,
    ]),
  );
}

test("a definition draws every compiled node and only its output join ends the graph", () => {
  const model = graphDefinition(REVIEW);

  expect(model.nodes.map((node) => node.id)).toEqual(REVIEW.nodes.map((node) => node.id));
  expect(new Set(Object.values(states(model)))).toEqual(new Set(["definition"]));
  expect(Object.fromEntries(model.nodes.map((node) => [node.id, node.role]))).toMatchObject({
    "3:join": "junction",
    "9:join": "junction",
    "10:join": "end",
  });
  expect(model.orphans).toEqual([]);
});

test("nodes without a record never read as executed", () => {
  const stopped = liveGraph(
    REVIEW,
    [record("0:changes", "succeeded"), record("1:branch", "failed")],
    "failed",
  );

  expect(states(stopped)).toMatchObject({
    "0:changes": "succeeded",
    "1:branch": "failed",
    "2:log": "not_run",
    "4:diff": "not_run",
    "10:join": "not_run",
  });
  expect(stopped.edges.filter((edge) => edge.taken).map((edge) => edge.id)).toEqual([
    "0:changes->1:branch:next",
  ]);

  const active = liveGraph(TRIAGE_V2, []);

  expect(new Set(Object.values(states(active)))).toEqual(new Set(["not_started"]));
});

test("only a next edge from a succeeded node into a node that ran in its scope reads as taken", () => {
  const taken = (model: GraphModel) =>
    model.edges.filter((edge) => edge.taken).map((edge) => edge.id);

  const review = liveGraph(
    REVIEW,
    [
      record("0:changes", "succeeded"),
      record("1:branch", "succeeded"),
      record("2:log", "succeeded"),
      record("3:join", "succeeded"),
      record("4:diff", "skipped"),
      record("5:prompt", "skipped"),
      record("9:join", "succeeded"),
      record("10:join", "skipped"),
    ],
    "succeeded",
  );

  // Branch arms and joins have records at both ends, but no record says which arm fired.
  expect(taken(review)).toEqual(["0:changes->1:branch:next", "2:log->3:join:next"]);

  const scoped = (index: number) =>
    liveGraph(TRIAGE_V2, [record("1:classify", "succeeded", 0), record("2:log", "running", index)]);

  expect(taken(scoped(0))).toEqual(["1:classify->2:log:next"]);
  expect(taken(scoped(1))).toEqual([]);
});

test("scoped executions roll up to the most urgent status with counts", () => {
  const model = liveGraph(TRIAGE_V2, [
    record("1:classify", "succeeded", 0),
    record("1:classify", "failed", 1),
    record("1:classify", "running", 2),
  ]);

  const classify = model.nodes.find((node) => node.id === "1:classify");

  expect(classify?.executions).toHaveLength(3);
  expect(classify?.state).toEqual({
    kind: "ran",
    status: "failed",
    counts: { succeeded: 1, failed: 1, running: 1 },
  });
});

test("the graph and the code view print one tally for a node, in flight or settled", () => {
  const classify = (nodeRuns: ReturnType<typeof record>[]) => {
    const model = liveGraph(TRIAGE_V2, nodeRuns);

    const node = model.nodes.find((entry) => entry.id === "1:classify");
    const marks = runMarks({ model, itemOpen: true, scopes: [], now: Date.parse(AT) });

    return node && { tally: nodeTally(node), note: marks.get(node.id)?.note };
  };

  const items = [
    record("1:classify", "succeeded", 0),
    record("1:classify", "skipped", 1),
    record("1:classify", "running", 2),
  ];

  expect(classify(items)).toEqual({ tally: "1/2", note: "1/2" });

  const retried = decodeBoundary(nodeRunSchema)({ ...record("1:classify", "running"), attempt: 2 });
  expect(classify([retried])).toEqual({ tally: "try 2 of 3", note: "try 2 of 3" });
  expect(classify([record("1:classify", "running")])?.tally).toBeNull();
});

test("records missing from a newer revision keep their original execution data", () => {
  const runs = ["0:fetch", "1:classify", "2:reply", "3:join"].map((id) => record(id, "succeeded"));
  expect(liveGraph(TRIAGE_V1, runs, "succeeded").orphans).toEqual([]);
  expect(liveGraph(TRIAGE_V2, runs, "succeeded").orphans).toEqual(runs.slice(2));
});

test("control nodes read as text: predicates by label, shell commands by argv", () => {
  const nodes = graphDefinition(RELEASE).byId;

  const branch = REVIEW.nodes.find((node) => node.kind === "branch");

  if (branch?.kind !== "branch") {
    throw new Error("The review fixture lost its branch.");
  }

  expect(predicateText(branch.predicate)).toBe("size(changes.stdout) ≤ 0");
  expect(nodes.get("2:branch")?.detail).toBe("if plan.dirty = true");
  expect(nodes.get("8:lint")?.detail).toBe("bun run lint");
  expect(nodes.get("15:map")?.detail).toBe("each plan.packages, 2 at a time");
  expect(nodes.get("3:fail")?.detail).toBe("The working tree has uncommitted changes.");
});

test("only control edges carry labels; sequence and join edges stay quiet", () => {
  const labels = new Map(
    graphDefinition(RELEASE).edges.map((edge) => [`${edge.from}->${edge.to}`, edge.label]),
  );

  expect(labels.get("2:branch->3:fail")).toBe("yes");
  expect(labels.get("7:parallel->12:typecheck")).toBe("types");
  expect(labels.get("15:map->16:publish/build")).toBe("each");
  expect(labels.get("18:publish/rescue->21:publish/format")).toBe("rescue");
  expect(labels.get("34:finally->48:clean")).toBe("cleanup");
  expect(labels.get("26:join->15:map")).toBeNull();
  expect(labels.get("0:status->1:plan")).toBeNull();
});

test("frames nest scopes and subgraph calls: map, then the publish subgraph, then its rescue", () => {
  const { groups, parentOf } = graphGroups(graphDefinition(RELEASE));
  const parents = Object.fromEntries(groups.map((group) => [group.id, group.parent]));

  expect(parents).toEqual({
    "scope:2:branch": null,
    "scope:7:parallel": null,
    "scope:15:map": null,
    "subgraph:publish@16": "scope:15:map",
    "scope:18:publish/rescue": "subgraph:publish@16",
    "scope:30:branch": null,
    "scope:34:finally": null,
    "scope:35:switch": "scope:34:finally",
  });

  // A control node sits in its own frame; the map's own join closes the subgraph call.
  expect(parentOf.get("15:map")).toBe("scope:15:map");
  expect(parentOf.get("25:publish/join")).toBe("subgraph:publish@16");
  expect(parentOf.get("26:join")).toBe("scope:15:map");
  expect(parentOf.get("0:status")).toBeNull();
});

test("two calls of one subgraph far apart get separate frames", () => {
  // Retag two runs of nodes as calls of one `deploy` subgraph, with other nodes in between.
  const calls = new Set([
    "16:publish/build",
    "17:publish/pack",
    "44:deploy",
    "45:sleep",
    "46:verify",
  ]);

  const retag = (id: string) =>
    calls.has(id) ? id.replace(/^(\d+):(?:publish\/)?/, "$1:deploy/") : id;

  const twice = decodeBoundary(graphViewSchema)({
    ...RELEASE,
    nodes: RELEASE.nodes.map((node) => ({ ...node, id: retag(node.id) })),
    edges: RELEASE.edges.map((edge) => ({ ...edge, from: retag(edge.from), to: retag(edge.to) })),
  });

  const subgraphs = graphGroups(graphDefinition(twice)).groups.filter(
    (group) => group.kind === "subgraph",
  );

  expect(subgraphs.map((group) => group.id)).toEqual([
    "subgraph:deploy@16",
    "subgraph:publish@18",
    "subgraph:deploy@44",
  ]);
});

test("layout runs left to right, keeps arms beside their control and the map's continuation after its body", () => {
  const x = (model: GraphModel) => {
    const boxes = layoutGraph(model).nodes;

    return (id: string) => boxes.get(id)?.x ?? Number.NaN;
  };

  const review = x(graphDefinition(REVIEW));
  expect(review("0:changes")).toBeLessThan(review("1:branch"));
  expect(review("1:branch")).toBeLessThan(review("10:join"));
  // The one-node yes arm starts beside the branch, not next to the merge.
  expect(review("2:log")).toBeLessThan(review("5:prompt"));

  const release = x(graphDefinition(RELEASE));
  expect(release("26:join")).toBeLessThan(release("27:join"));
  expect(release("16:publish/build")).toBeLessThan(release("28:notes"));
});

test("the first view frames the run where it is: inner work in flight, else failures, else the entry", () => {
  const focus = (...runs: NodeRun[]) => focusNodes(liveGraph(RELEASE, runs), RELEASE.entry);

  expect(focus(record("15:map", "running"), record("16:publish/build", "running"))).toEqual([
    "16:publish/build",
  ]);
  expect(focus(record("7:parallel", "running"))).toEqual(["7:parallel"]);
  expect(focus(record("0:status", "succeeded"), record("1:plan", "failed"))).toEqual(["1:plan"]);
  expect(focusNodes(graphDefinition(RELEASE), RELEASE.entry)).toEqual(["0:status"]);
});

test("the outline prints every node after a control block, with the SDK's builder names", () => {
  const { content, ranges } = printOutline(RELEASE);

  const merged = new Set(
    RELEASE.edges.filter((edge) => edge.kind === "join").map((edge) => String(edge.to)),
  );

  const visible = RELEASE.nodes.filter((node) => node.kind !== "join" || !merged.has(node.id));

  expect(new Set(ranges.map((range) => range.nodeId))).toEqual(
    new Set(visible.map((node) => node.id)),
  );

  expect(content).toContain("switch_(input.channel, {");
  expect(content).toContain("finally_({");
});

test("a warm graph shows its own source or its outline after a newer revision is saved", () => {
  const graph = { graph: REVIEW, revision: "a".repeat(64) };

  const source = (revision: string) =>
    decodeBoundary(sourceArtifactSchema)({
      status: "available",
      version: 1,
      revision,
      files: [{ id: "file-1", path: "review.ts", content: "saved text" }],
      ranges: [],
    });

  expect(sourceListing(graph, source(graph.revision))?.files[0]?.content).toBe("saved text");
  expect(sourceListing(graph, source("b".repeat(64)))?.files[0]?.content).toBe(
    printOutline(REVIEW).content,
  );
});
