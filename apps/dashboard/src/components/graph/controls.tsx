import { MiniMap, useReactFlow, useStore } from "@xyflow/react";
import { FIT_PADDING, type GraphLayout } from "../../lib/graph-layout";
import { statusTone, TONE_FILL } from "../../lib/status";
import { Icon } from "../ui/icon";
import type { FrameNode } from "./frame";
import type { FlowNode } from "./node";

const MINIMAP_WIDTH = 240;

/** Long graphs are wide and short, so the minimap takes their shape instead of a fixed box. */
function minimapSize(layout: GraphLayout) {
  const ratio = layout.size.height / Math.max(layout.size.width, 1);

  return {
    width: MINIMAP_WIDTH,
    height: Math.round(Math.min(Math.max(MINIMAP_WIDTH * ratio, 72), 180)),
  };
}

// XYFlow paints minimap nodes with an inline fill, so colours go in as values, not classes.
function miniFill(node: FlowNode | FrameNode): string {
  if (node.type === "frame") {
    return "transparent";
  }

  const { state } = node.data.model;

  return state.kind === "ran" ? TONE_FILL[statusTone(state.status)] : "var(--line-strong)";
}

function miniStroke(node: FlowNode | FrameNode): string {
  return node.type === "frame" ? "var(--line-strong)" : "transparent";
}

export function GraphMinimap({ layout }: { layout: GraphLayout }) {
  return (
    <MiniMap<FlowNode | FrameNode>
      pannable
      zoomable
      position="bottom-right"
      ariaLabel="Minimap"
      nodeBorderRadius={3}
      nodeColor={miniFill}
      nodeStrokeColor={miniStroke}
      nodeStrokeWidth={6}
      className="loopy-minimap float"
      style={minimapSize(layout)}
    />
  );
}

export function ViewControls(props: { minimap: boolean; onMinimap: (shown: boolean) => void }) {
  const { minimap, onMinimap } = props;
  const { zoomIn, zoomOut, fitView } = useReactFlow();
  const zoom = useStore((state) => state.transform[2]);

  return (
    <div className="float flex h-9 items-center gap-1 px-1 text-xs">
      <span className="flex items-center">
        <button
          type="button"
          className="icon-btn size-7"
          onClick={() => void zoomOut({ duration: 160 })}
          aria-label="Zoom out"
        >
          <Icon name="zoomOut" />
        </button>
        <span className="w-10 text-center font-mono text-muted tabular-nums">
          {Math.round(zoom * 100)}%
        </span>
        <button
          type="button"
          className="icon-btn size-7"
          onClick={() => void zoomIn({ duration: 160 })}
          aria-label="Zoom in"
        >
          <Icon name="zoomIn" />
        </button>
        <button
          type="button"
          className="icon-btn size-7"
          onClick={() => void fitView({ padding: FIT_PADDING, maxZoom: 1, duration: 240 })}
          aria-label="Fit the graph to the view"
          title="Fit to view"
        >
          <Icon name="fit" />
        </button>
        <button
          type="button"
          className="icon-btn size-7"
          aria-pressed={minimap}
          onClick={() => onMinimap(!minimap)}
          aria-label={minimap ? "Hide the minimap" : "Show the minimap"}
          title="Minimap"
        >
          <Icon name="minimap" />
        </button>
      </span>
    </div>
  );
}
