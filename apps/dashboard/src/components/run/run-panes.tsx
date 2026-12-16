import type {
  GraphRevisionView,
  RunSnapshotView,
  ScopeCountsView,
  SourceArtifact,
} from "@loopy/contract";
import { scopeKey } from "../../lib/format";
import type { GraphModel, GraphNodeModel } from "../../lib/graph";
import type { GraphLayout } from "../../lib/graph-layout";
import { type focusOf, focusSummary, RUN_VIEWS, type RunViewMode } from "../../lib/run-focus";
import { mapRunning, type NodeMark } from "../../lib/run-marks";
import type { Loaded, ScopeTuple } from "../../lib/view-models";
import { SourcePane } from "../code/source-pane";
import { GraphPane } from "../graph/pane";
import { Icon } from "../ui/icon";
import { Segmented } from "../ui/segmented";
import { HookHistory, RunGuide } from "./guide";
import { MapPicker } from "./map-items";
import { type MapPlace, RunNodePanel } from "./node-panel";

const VIEW_LABEL = {
  code: "Code",
  split: "Both",
  graph: "Graph",
} satisfies Record<RunViewMode, string>;

/*
 * Pane heights. Code sizes to its lines between a floor and a cap, so a short file does not
 * leave a screen of empty panel. The graph needs a fixed box, so graph and split views take the
 * cap. The cap leaves room for the run header and the timeline bar on a laptop screen.
 */
const CODE_HEIGHT =
  "min-h-[400px] max-h-[70vh] lg:max-h-[clamp(400px,calc(100dvh-var(--head-h)-240px),640px)]";

const FIXED_HEIGHT = "h-[clamp(400px,calc(100dvh-var(--head-h)-240px),640px)]";

const SIDE_HEIGHT = "max-h-[70vh] lg:max-h-[clamp(400px,calc(100dvh-var(--head-h)-240px),640px)]";

function ItemChip({ item, onClose }: { item: ScopeTuple; onClose: () => void }) {
  return (
    <span className="flex shrink-0 items-center gap-1 rounded-control bg-active-soft py-0.5 pr-0.5 pl-2 text-xs text-active">
      Item
      {item.map((part) => (
        <code key={`${part.nodeId}:${part.index}`} className="tabular-nums">
          #{part.index}
        </code>
      ))}
      <button
        type="button"
        className="icon-btn size-6 text-active"
        aria-label="Close item, show the run's top level"
        title="Close item"
        onClick={onClose}
      >
        <Icon name="close" size={12} />
      </button>
    </span>
  );
}

export function RunViewPane(props: {
  view: RunViewMode;
  onView: (view: RunViewMode) => void;
  item: ScopeTuple | null;
  onCloseItem: () => void;
  source: Loaded<SourceArtifact>;
  graph: GraphRevisionView;
  model: GraphModel;
  layout: GraphLayout;
  marks: Map<string, NodeMark>;
  selected: string | null;
  onSelect: (id: string | null) => void;
}) {
  const { view, onView, item, onCloseItem, source, graph, model, layout, marks, selected } = props;
  const { onSelect } = props;

  const switcher = (
    <Segmented
      label="Show"
      value={view}
      options={RUN_VIEWS.map((value) => ({ value, label: VIEW_LABEL[value] }))}
      onChange={onView}
    />
  );

  const code = (
    <SourcePane
      source={source}
      graph={graph.graph}
      marks={marks}
      selected={selected}
      onSelect={onSelect}
      toolbar={
        <>
          {item !== null && <ItemChip item={item} onClose={onCloseItem} />}
          {switcher}
        </>
      }
    />
  );

  const drawing = (
    <GraphPane
      model={model}
      layout={layout}
      entry={graph.graph.entry}
      revision={graph.revision}
      selected={selected}
      onSelect={onSelect}
    />
  );

  return (
    <div
      className={`panel flex min-w-0 flex-col overflow-hidden ${view === "code" ? CODE_HEIGHT : FIXED_HEIGHT}`}
    >
      {view === "graph" && (
        <>
          <div className="flex min-h-11 items-center justify-end gap-2 border-b border-line px-2">
            {item !== null && <ItemChip item={item} onClose={onCloseItem} />}
            {switcher}
          </div>
          <div className="min-h-0 flex-1">{drawing}</div>
        </>
      )}
      {view === "split" && (
        <div className="grid min-h-0 flex-1 lg:grid-cols-2">
          <div className="flex min-h-0 min-w-0 flex-col border-line lg:border-r">{code}</div>
          <div className="min-h-[360px] min-w-0">{drawing}</div>
        </div>
      )}
      {view === "code" && code}
    </div>
  );
}

export function RunSidePanel(props: {
  runId: string;
  snapshot: RunSnapshotView;
  model: GraphModel;
  marks: Map<string, NodeMark>;
  scopes: ScopeCountsView[];
  inspected: GraphNodeModel | undefined;
  selectedScope: ScopeTuple | null;
  focus: ReturnType<typeof focusOf>;
  item: ScopeTuple | null;
  onSelect: (id: string | null) => void;
  onOpenItem: (index: number) => void;
  now: number;
}) {
  const { runId, snapshot, model, marks, scopes, inspected, selectedScope, focus, item } = props;
  const { onSelect, onOpenItem, now } = props;
  const openEntry = focus ? item?.find((part) => part.nodeId === focus.mapId) : undefined;
  const mapModel = focus ? model.nodes.find((node) => node.id === focus.mapId) : undefined;

  const panel = (place: MapPlace) =>
    inspected && (
      <RunNodePanel
        runId={runId}
        node={inspected}
        scope={selectedScope}
        place={place}
        openItem={openEntry?.index ?? null}
        onOpenItem={onOpenItem}
        onSelectMap={() => focus && onSelect(focus.mapId)}
        onClose={() => onSelect(null)}
        now={now}
      />
    );

  return (
    <div className={`panel flex min-h-0 flex-col overflow-hidden ${SIDE_HEIGHT}`}>
      {inspected ? (
        focus === null ? (
          panel({ kind: "none" })
        ) : focus.parentScope === null ? (
          panel({ kind: "unreachable" })
        ) : (
          // Keyed by map and scope, so the list keeps its page and filter while the reader moves
          // between the map and the nodes inside it.
          <MapPicker
            key={`${focus.mapId}:${scopeKey(focus.parentScope)}`}
            runId={runId}
            mapId={focus.mapId}
            parentScope={focus.parentScope}
          >
            {(picker) =>
              panel({
                kind: focus.inside ? "inside" : "map",
                picker,
                summary: focusSummary(scopes, focus),
                running: mapRunning(mapModel),
              })
            }
          </MapPicker>
        )
      ) : (
        <div className="min-h-0 flex-1 overflow-y-auto">
          <RunGuide model={model} marks={marks} onSelect={onSelect} />
          <HookHistory hooks={snapshot.hooks} truncated={snapshot.hooksTruncated} />
        </div>
      )}
    </div>
  );
}
