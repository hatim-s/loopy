import {
  controlArms,
  executionKeyString,
  type GraphView,
  isTerminalRun,
  type NodeRun,
  type RunStatus,
} from "@loopy/contract";
import { kindDetail } from "./graph-text";
import { byUrgency, type NodeRunStatus } from "./status";
import type { ScopeTuple } from "./view-models";

export type GraphNode = GraphView["nodes"][number];

type GraphEdge = GraphView["edges"][number];

/** A drawn edge: a graph edge, or a control's entry into one of its arms. */
type DrawnEdge = {
  from: GraphEdge["from"];
  to: GraphEdge["to"];
  kind: GraphEdge["kind"] | "yes" | "no" | "case" | "each" | "cleanup" | "rescue";
  label: string | null;
};

/**
 * What the graph knows about one node. `definition` has no run to compare against. An idle
 * node is known absent only when its scope was loaded completely; otherwise it is not loaded.
 */
export type NodeState =
  | { kind: "definition" }
  | { kind: "idle"; reason: "not_started" | "not_run" | "not_loaded" }
  | { kind: "ran"; status: NodeRunStatus; counts: Partial<Record<NodeRunStatus, number>> };

/**
 * How a node draws. Work runs author code or a command. Control routes into scoped arms. Wait
 * holds the run for a person or a timer. Value nodes compute inline. A junction merges arms back
 * together, and the end is the top-level join that carries the graph's output.
 */
export type NodeRole = "work" | "control" | "wait" | "value" | "fail" | "junction" | "end";

const ROLE = {
  code: "work",
  command: "work",
  branch: "control",
  switch: "control",
  map: "control",
  parallel: "control",
  finally: "control",
  rescue: "control",
  wait: "wait",
  sleep: "wait",
  fail: "fail",
  format: "value",
  log: "value",
  now: "value",
  uuid: "value",
  random: "value",
  join: "junction",
} satisfies Record<GraphNode["kind"], NodeRole>;

export type GraphNodeModel = {
  id: GraphNode["id"];
  node: GraphNode;
  /** The maps whose scopes hold this node, outermost first. A non-empty list runs per item. */
  maps: GraphNode["id"][];
  role: NodeRole;
  title: string;
  detail: string | null;
  executions: NodeRun[];
  state: NodeState;
};

export type GraphEdgeModel = DrawnEdge & { id: string; taken: boolean };

type ExecutionCoverage = { scope: ScopeTuple; complete: boolean };

export type GraphModel = {
  historyIncomplete: boolean;
  nodes: GraphNodeModel[];
  edges: GraphEdgeModel[];
  /** Records whose node is absent from the graph, which means the graph is not the pinned one. */
  orphans: NodeRun[];
};

function nodeState(executions: NodeRun[], run: RunStatus, complete: boolean): NodeState {
  const first = executions[0];

  if (first === undefined) {
    if (!complete) {
      return { kind: "idle", reason: "not_loaded" };
    }

    return { kind: "idle", reason: isTerminalRun(run) ? "not_run" : "not_started" };
  }

  const counts: Partial<Record<NodeRunStatus, number>> = {};
  let status = first.status;

  for (const execution of executions) {
    counts[execution.status] = (counts[execution.status] ?? 0) + 1;
    status = byUrgency(execution.status, status) < 0 ? execution.status : status;
  }

  return { kind: "ran", status, counts };
}

/**
 * Node runs record no incoming edge, so this infers one. A `next` edge counts when its source
 * succeeded and its target then ran, not skipped, in the same scope. The sequence engine walks
 * only `next` edges, which makes that exact for it. Control edges stay unmarked until branch,
 * switch and scope nodes record the arm they chose.
 */
function tookNext(
  edge: DrawnEdge,
  byNode: Map<string, NodeRun[]>,
  records: Map<string, NodeRun>,
): boolean {
  if (edge.kind !== "next") {
    return false;
  }

  return (
    byNode.get(edge.from)?.some((source) => {
      if (source.status !== "succeeded") {
        return false;
      }

      const target = records.get(executionKeyString({ ...source.key, nodeId: edge.to }));

      return target !== undefined && target.status !== "skipped";
    }) ?? false
  );
}

// Control edges name the arm they enter; a body entry reads as plain sequence.
function armEdges(node: GraphNode): DrawnEdge[] {
  const from = node.id;

  return controlArms(node).map(([label, to]) => {
    if (node.kind === "parallel" || node.kind === "switch") {
      return { from, to, kind: "case", label };
    }

    if (label === "body") {
      return { from, to, kind: "next", label: null };
    }

    const kind =
      label === "yes" || label === "no" || label === "each" || label === "cleanup"
        ? label
        : "rescue";

    return { from, to, kind, label: kind };
  });
}

export type GraphDefinition = GraphModel & {
  byId: Map<string, GraphNodeModel>;
  /** An undefined owner means the map runs at the root. */
  mapOwners: Set<GraphNode["id"] | undefined>;
};

// Labels, edges and enclosing maps are fixed for the lifetime of a revision.
export function graphDefinition(graph: GraphView): GraphDefinition {
  const outgoing = new Map(graph.nodes.map((node) => [node.id, armEdges(node)]));

  for (const edge of graph.edges) {
    outgoing.get(edge.from)?.push({ ...edge, label: null });
  }

  const definitions = new Map(graph.nodes.map((node) => [node.id, node]));

  const byId = new Map<string, GraphNodeModel>();
  const mapOwners = new Set<GraphNode["id"] | undefined>();

  for (const node of graph.nodes) {
    const maps: GraphNode["id"][] = [];
    let parent = node.scope === null ? undefined : definitions.get(node.scope);

    while (parent) {
      if (parent.kind === "map") {
        maps.unshift(parent.id);
      }

      parent = parent.scope === null ? undefined : definitions.get(parent.scope);
    }

    if (node.kind === "map") {
      mapOwners.add(maps.at(-1));
    }

    byId.set(node.id, {
      id: node.id,
      node,
      maps,
      role:
        node.kind === "join" && node.scope === null && outgoing.get(node.id)?.length === 0
          ? "end"
          : ROLE[node.kind],
      title: node.label ?? node.kind,
      detail: kindDetail(node),
      state: { kind: "definition" },
      executions: [],
    });
  }

  return {
    byId,
    mapOwners,
    nodes: [...byId.values()],
    historyIncomplete: false,
    orphans: [],
    edges: Array.from(outgoing.values())
      .flat()
      .map((edge) => ({
        ...edge,
        id: `${edge.from}->${edge.to}:${edge.kind === "case" ? `case:${edge.label}` : edge.kind}`,
        taken: false,
      })),
  };
}

/** Executions keep the snapshot's order. A selected execution can fill a gap in a bounded page. */
export function graphForRun(
  definition: GraphDefinition,
  run: {
    status: RunStatus;
    nodeRuns: NodeRun[];
    coverage: ExecutionCoverage[];
    selectedExecutions?: NodeRun[];
  },
): GraphModel {
  const records = new Map(
    run.nodeRuns.map((execution) => [executionKeyString(execution.key), execution]),
  );

  for (const execution of run.selectedExecutions ?? []) {
    records.set(executionKeyString(execution.key), execution);
  }

  const byNode = new Map<string, NodeRun[]>();

  for (const execution of records.values()) {
    const runs = byNode.get(execution.key.nodeId) ?? [];
    runs.push(execution);
    byNode.set(execution.key.nodeId, runs);
  }

  const nodes = definition.nodes.map((node) => {
    const executions = byNode.get(node.id) ?? node.executions;

    const complete = run.coverage.some(
      (page) =>
        page.complete &&
        page.scope.length === node.maps.length &&
        page.scope.every((part, index) => part.nodeId === node.maps[index]),
    );

    return { ...node, executions, state: nodeState(executions, run.status, complete) };
  });

  return {
    historyIncomplete: run.coverage.some((page) => !page.complete),
    nodes,
    edges: definition.edges.map((edge) =>
      tookNext(edge, byNode, records) ? { ...edge, taken: true } : edge,
    ),
    orphans: [...records.values()].filter(
      (execution) => !definition.byId.has(execution.key.nodeId),
    ),
  };
}
