import type { Edge, Graph } from ".";
import type { ControlNode, Node } from "./nodes";
import type { NodeId, RefLookup } from "./values";

export type Context = {
  graph: Pick<Graph, "input" | "nodes" | "edges">;
  nodes: Map<string, Node>;
  continuations?: Map<NodeId, Set<NodeId>>;
  bodies?: Map<NodeId, Bodies>;
  bindings?: Map<string, Node>;
};

/** Each scoped entry a control node routes into, named the way authors and views label it. */
export function arms(
  node: ControlNode | { readonly kind: Exclude<Node["kind"], ControlNode["kind"]> },
): [name: string, entry: NodeId][] {
  switch (node.kind) {
    case "branch":
      return [
        ["yes", node.arms.yes],
        ["no", node.arms.no],
      ];
    case "switch":
      return [
        ...Object.entries(node.cases),
        ...(node.default === null ? [] : [["default", node.default] satisfies [string, NodeId]]),
      ];
    case "map":
      return [["each", node.body]];
    case "parallel":
      return Object.entries(node.branches);
    case "finally":
      return [
        ["body", node.body],
        ["cleanup", node.cleanup],
      ];
    case "rescue":
      return [
        ["body", node.body],
        ["handler", node.handler],
      ];
    default:
      return [];
  }
}

export function targets(node: Node): NodeId[] {
  return arms(node).map(([, entry]) => entry);
}

export function ancestors(node: Node, nodes: Map<string, Node>): Node[] {
  const result: Node[] = [];
  const seen = new Set<string>([node.id]);
  let parent = node.scope === null ? undefined : nodes.get(node.scope);

  while (parent && !seen.has(parent.id)) {
    result.push(parent);
    seen.add(parent.id);
    parent = parent.scope === null ? undefined : nodes.get(parent.scope);
  }

  return result;
}

function reachable(context: Context, from: NodeId, to?: NodeId): Set<NodeId> {
  const seen = new Set<NodeId>();
  const pending = [from];

  for (let id = pending.pop(); id !== undefined; id = pending.pop()) {
    if (seen.has(id)) {
      continue;
    }

    seen.add(id);

    if (id === to) {
      break;
    }

    const node = context.nodes.get(id);

    if (node) {
      for (const next of continuationTargets(context, node)) {
        pending.push(next);
      }
    }
  }

  return seen;
}

export function scopeReaches(context: Context, from: NodeId, to: NodeId): boolean {
  return reachable(context, from, to).has(to);
}

type Bodies = {
  entries: Map<NodeId, NodeId | null>;
  tails: Map<NodeId, NodeId>;
};

function tailOrder(context: Context) {
  const order = new Map<NodeId, Map<NodeId, number>>();

  // Malformed arms may have several tails. Use the first in graph order for diagnostics.
  for (const [index, node] of context.graph.nodes.entries()) {
    if (node.scope && (node.kind === "join" || node.kind === "fail") && isBodyTail(context, node)) {
      const tails = order.get(node.scope) ?? new Map<NodeId, number>();

      if (!tails.has(node.id)) {
        tails.set(node.id, index);
        order.set(node.scope, tails);
      }
    }
  }

  return order;
}

function indexBodies(context: Context) {
  const order = tailOrder(context);
  const bodies = new Map<NodeId, Bodies>();

  for (const owner of context.nodes.values()) {
    const entries = targets(owner);

    if (!entries.length) {
      continue;
    }

    const body: Bodies = { entries: new Map(), tails: new Map() };
    const tails = order.get(owner.id);

    for (const entry of entries) {
      let first = Infinity;

      for (const id of reachable(context, entry)) {
        // An id reached by two arms belongs to neither for visibility checks.
        body.entries.set(id, body.entries.has(id) ? null : entry);
        const index = tails?.get(id);

        if (index !== undefined && index < first) {
          first = index;
          body.tails.set(entry, id);
        }
      }
    }

    bodies.set(owner.id, body);
  }

  return bodies;
}

function bodies(context: Context, owner: NodeId) {
  context.bodies ??= indexBodies(context);

  return context.bodies.get(owner);
}

export function bodyTail(context: Context, owner: NodeId, entry: NodeId) {
  return bodies(context, owner)?.tails.get(entry) ?? entry;
}

export function bodyEntry(context: Context, node: Node) {
  return node.scope === null ? undefined : bodies(context, node.scope)?.entries.get(node.id);
}

export function sameBody(context: Context, left: Node, right: Node): boolean {
  if (left.scope === null && right.scope === null) {
    return true;
  }

  const entry = bodyEntry(context, left);

  return entry != null && entry === bodyEntry(context, right);
}

// A map body's join edge returns to the map for the next item; it never continues the graph.
export function isScopeJoin(context: Context, edge: Edge): boolean {
  const source = context.nodes.get(edge.from);
  const owner = context.nodes.get(edge.to);

  return (
    edge.kind === "join" &&
    owner?.kind === "map" &&
    source?.kind === "join" &&
    source.scope === edge.to
  );
}

// An arm's last edge can also continue its owner. Keep graph order and collapse duplicate targets.
function indexContinuations(context: Context) {
  const next = new Map<NodeId, Set<NodeId>>();

  for (const edge of context.graph.edges) {
    const from = context.nodes.get(edge.from);

    if (!from || isScopeJoin(context, edge)) {
      continue;
    }

    for (const { id } of [from, ...ancestors(from, context.nodes)]) {
      const targets = next.get(id) ?? new Set<NodeId>();
      targets.add(edge.to);
      next.set(id, targets);
    }
  }

  return next;
}

export function continuationTargets(context: Context, node: Node): NodeId[] {
  context.continuations ??= indexContinuations(context);

  return Array.from(context.continuations.get(node.id) ?? []).filter(
    (id) => context.nodes.get(id)?.scope === node.scope,
  );
}

export function isBodyTail(context: Context, node: Node): boolean {
  return continuationTargets(context, node).length === 0;
}

export function bindingIds(node: Node) {
  return node.kind === "map" ? [node.item, node.index] : node.kind === "rescue" ? [node.error] : [];
}

export function binding(context: Context, ref: RefLookup): Node | undefined {
  if (!context.bindings) {
    context.bindings = new Map();

    for (const node of context.graph.nodes) {
      for (const id of bindingIds(node)) {
        if (!context.bindings.has(id)) {
          context.bindings.set(id, node);
        }
      }
    }
  }

  return context.bindings.get(ref.ref);
}
