import type { GraphRevisionView, LoopyView } from "@loopy/contract";
import { createFileRoute, Link } from "@tanstack/react-router";
import { Schema } from "effect";
import { useMemo } from "react";
import { SourcePane } from "../components/code/source-pane";
import { GraphPane } from "../components/graph/pane";
import { LoopyHead } from "../components/loopies/loopy-head";
import { NodeDetails } from "../components/run/node-panel";
import { RunTable } from "../components/runs/run-table";
import { Icon, type IconName } from "../components/ui/icon";
import { Load, Note } from "../components/ui/load";
import { PagerFoot } from "../components/ui/pager";
import { useClock } from "../lib/clock";
import { graphModel } from "../lib/graph";
import { layoutGraph } from "../lib/graph-layout";
import { loopyInWorkspace, loopyTarget } from "../lib/loopy-table";
import { useNodeSelection } from "../lib/node-selection";
import { useRunPages } from "../lib/pages";
import { definitionMarks } from "../lib/run-marks";
import { searchField } from "../lib/search";
import { useLoopyGraph, useLoopyRows, useLoopySource } from "../lib/ui-data";

const PANES = ["both", "code", "graph"] as const;

const searchSchema = Schema.Struct({
  workspace: searchField(Schema.String),
  node: searchField(Schema.String),
  panes: searchField(Schema.Literals(PANES)),
});

export const Route = createFileRoute("/loopies/$slug")({
  validateSearch: Schema.decodeUnknownSync(searchSchema),
  component: LoopyPage,
});

function PaneToggle(props: {
  icon: IconName;
  label: string;
  shown: boolean;
  onToggle: () => void;
}) {
  const { icon, label, shown, onToggle } = props;

  return (
    <button type="button" className="text-btn text-xs" aria-pressed={shown} onClick={onToggle}>
      <Icon name={icon} size={14} />
      {shown ? `Hide ${label.toLowerCase()}` : `Show ${label.toLowerCase()}`}
    </button>
  );
}

function Definition({ loopy, graph }: { loopy: LoopyView; graph: GraphRevisionView }) {
  const { node: selected = null, panes = "both" } = Route.useSearch();
  const navigate = Route.useNavigate();
  const source = useLoopySource(loopy.slug, loopy.workspace);
  const model = useMemo(() => graphModel(graph.graph, null), [graph.graph]);
  const layout = useMemo(() => layoutGraph(model), [model]);
  const marks = useMemo(() => definitionMarks(model), [model]);
  const inspected = model.nodes.find((node) => node.id === selected);

  const select = useNodeSelection(selected, (node) =>
    navigate({ search: (prev) => ({ ...prev, node }), replace: true }),
  );

  const setPanes = (next: (typeof PANES)[number]) =>
    void navigate({
      search: (prev) => ({ ...prev, panes: next === "both" ? undefined : next }),
      replace: true,
    });

  const showCode = panes !== "graph";
  const showGraph = panes !== "code";

  const toggles = (
    <span className="flex shrink-0 items-center">
      <PaneToggle
        icon="code"
        label="Code"
        shown={showCode}
        onToggle={() => setPanes(showCode ? "graph" : "both")}
      />
      <PaneToggle
        icon="graph"
        label="Graph"
        shown={showGraph}
        onToggle={() => setPanes(showGraph ? "code" : "both")}
      />
    </span>
  );

  // Both panes stay mounted. Hiding one only hides it, so the graph keeps its zoom and pan and
  // the code keeps its scroll when the reader brings it back.
  return (
    <div className={`grid gap-3 ${inspected ? "xl:grid-cols-[minmax(0,1fr)_360px]" : ""}`}>
      <div
        className={`panel grid h-[clamp(420px,calc(100dvh-var(--head-h)-200px),720px)] min-w-0 overflow-hidden ${showCode && showGraph ? "lg:grid-cols-2" : ""}`}
      >
        <div
          className={`min-h-0 min-w-0 flex-col border-line lg:border-r ${showCode ? "flex" : "hidden"}`}
        >
          <SourcePane
            source={source}
            graph={graph.graph}
            marks={marks}
            selected={selected}
            onSelect={select}
            toolbar={toggles}
          />
        </div>
        <div className={`min-h-0 min-w-0 flex-col ${showGraph ? "flex" : "hidden"}`}>
          {!showCode && (
            <div className="flex min-h-11 items-center justify-end border-b border-line px-2">
              {toggles}
            </div>
          )}
          <div className="min-h-0 flex-1">
            <GraphPane
              model={model}
              layout={layout}
              entry={graph.graph.entry}
              revision={graph.revision}
              selected={selected}
              onSelect={select}
            />
          </div>
        </div>
      </div>
      {inspected && (
        <div className="panel flex max-h-[clamp(420px,calc(100dvh-var(--head-h)-200px),720px)] min-h-0 flex-col overflow-hidden">
          <NodeDetails node={inspected} onClose={() => select(null)} />
        </div>
      )}
    </div>
  );
}

const RUN_ROWS = 25;

function LoopyRuns({ loopy }: { loopy: LoopyView }) {
  const target = loopyTarget(loopy);
  const pager = useRunPages(target, RUN_ROWS);
  const now = useClock();

  return (
    <section className="table-card" aria-label="Runs of this loopy">
      <div className="panel-head">
        <h2>Runs</h2>
        <Link to="/runs" search={target} className="ml-auto text-xs">
          Filter all runs
        </Link>
      </div>
      <Load value={pager} pending={<Note>Loading runs.</Note>}>
        {(page, fetching) => (
          <>
            {page.rows.length === 0 ? (
              <Note>No run yet.</Note>
            ) : (
              <RunTable runs={page.rows} now={now} withLoopy={false} busy={fetching} />
            )}
            <PagerFoot pager={pager} noun="runs">
              Newest first
            </PagerFoot>
          </>
        )}
      </Load>
    </section>
  );
}

function LoopyDetail({ loopy }: { loopy: LoopyView }) {
  const graph = useLoopyGraph(loopy.slug, loopy.workspace);

  return (
    <>
      <LoopyHead loopy={loopy} graph={graph.state === "ready" ? graph.data : null} />
      <Load value={graph} pending={<Note>Loading the saved graph.</Note>}>
        {(data) => <Definition loopy={loopy} graph={data} />}
      </Load>
      <LoopyRuns loopy={loopy} />
    </>
  );
}

function LoopyPage() {
  const { slug } = Route.useParams();
  const { workspace } = Route.useSearch();
  const loopies = useLoopyRows();

  return (
    <div className="flex w-full flex-col gap-4 px-6 pt-5 pb-10 max-md:px-3">
      <Load value={loopies} pending={<p className="text-muted">Loading loopy.</p>}>
        {(data) => {
          const loopy = loopyInWorkspace(data, slug, workspace);

          return loopy ? (
            <LoopyDetail loopy={loopy} />
          ) : (
            <p className="text-muted">No saved loopy has this slug in this workspace.</p>
          );
        }}
      </Load>
    </div>
  );
}
