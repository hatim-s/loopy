import { type ExecutionPage, executionKeyString, type ScopeCountsView } from "@loopy/contract";
import { scopeKey } from "./format";
import type { GraphDefinition, GraphNode } from "./graph";
import type { ExecutionRow, ScopeTuple } from "./view-models";

export const RUN_VIEWS = ["code", "split", "graph"] as const;

export type RunViewMode = (typeof RUN_VIEWS)[number];

/** The map the reader is looking at, and the scope its item picker lists. */
type MapFocus = {
  mapId: GraphNode["id"];
  /** Null when the map itself runs per item of an outer map with no item open. */
  parentScope: ScopeTuple | null;
  /** The selection is a node inside the map rather than the map. */
  inside: boolean;
};

/**
 * Where a node executes: the top level, or the open item of the map that owns it. Null when it
 * runs per item and that map has no item open.
 */
export function scopeOf(
  definition: GraphDefinition,
  item: ScopeTuple | null,
  nodeId: string,
): ScopeTuple | null {
  const node = definition.byId.get(nodeId);

  if (!node) {
    return null;
  }

  const owner = node.maps.at(-1);

  if (owner === undefined) {
    return [];
  }

  const depth = item?.findIndex((part) => part.nodeId === owner) ?? -1;

  return item && depth >= 0 ? item.slice(0, depth + 1) : null;
}

export function focusOf(
  definition: GraphDefinition,
  item: ScopeTuple | null,
  selected: string,
): MapFocus | null {
  const node = definition.byId.get(selected);

  if (node?.node.kind === "map") {
    return { mapId: node.id, parentScope: scopeOf(definition, item, node.id), inside: false };
  }

  const mapId = node?.maps.at(-1);

  return mapId === undefined
    ? null
    : { mapId, parentScope: scopeOf(definition, item, mapId), inside: true };
}

function firstInside(graph: GraphDefinition, mapId: string): GraphNode["id"] | null {
  const map = graph.byId.get(mapId)?.node;
  let id = map?.kind === "map" ? map.body : undefined;

  while (id !== undefined) {
    const node = graph.byId.get(id)?.node;

    if (node === undefined || node.kind !== "join") {
      return node?.id ?? null;
    }

    id = graph.edges.find((edge) => edge.from === id && edge.kind === "next")?.to;
  }

  return null;
}

/**
 * Opening an item from the map's list moves to the first node it runs, where the item's input,
 * output and error live. From a node inside the map, the node stays. Null when the map is
 * unreachable because an outer item is closed.
 */
export function openItemTarget(
  focus: MapFocus,
  graph: GraphDefinition,
  index: number,
): { item: ScopeTuple; node?: string } | null {
  if (focus.parentScope === null) {
    return null;
  }

  const item = [...focus.parentScope, { nodeId: focus.mapId, index }];

  return focus.inside ? { item } : { item, node: firstInside(graph, focus.mapId) ?? focus.mapId };
}

export function focusSummary(
  scopes: readonly ScopeCountsView[],
  focus: MapFocus,
): ScopeCountsView | undefined {
  if (focus.parentScope === null) {
    return undefined;
  }

  const parent = scopeKey(focus.parentScope);

  return scopes.find(
    (summary) => summary.nodeId === focus.mapId && scopeKey(summary.parentScope) === parent,
  );
}

/** An execution key is unique in a scope. A miss on a partial page still needs a lookup. */
export function pageExecution(
  page: ExecutionPage | undefined,
  nodeId: string | null,
): ExecutionRow | null | undefined {
  const execution = page?.items.find((item) => item.key.nodeId === nodeId);

  if (!page || !execution) {
    return page?.next === null ? null : undefined;
  }

  return {
    execution,
    truncatedOutputBytes: page.truncatedOutputs[executionKeyString(execution.key)] ?? null,
  };
}
