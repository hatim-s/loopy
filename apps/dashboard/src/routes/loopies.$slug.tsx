import type { GraphRevisionView, LoopyView } from "@loopy/contract";
import { createFileRoute, Link } from "@tanstack/react-router";
import { Schema } from "effect";
import { useMemo } from "react";
import { SourcePane } from "../components/code/source-pane";
import { GraphPane } from "../components/graph/pane";
import { LoopyHead } from "../components/loopies/loopy-head";
import { NodeDetails } from "../components/run/node-panel";
import { RunHistory } from "../components/runs/run-table";
import { Icon } from "../components/ui/icon";
import { Load, Note } from "../components/ui/load";
import { graphDefinition } from "../lib/graph";
import { loopyInWorkspace, loopyTarget } from "../lib/loopy-table";
import { useNodeSelection } from "../lib/node-selection";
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

function Definition({ loopy, graph }: { loopy: LoopyView; graph: GraphRevisionView }) {
  const { node: selected = null, panes = "both" } = Route.useSearch();
  const navigate = Route.useNavigate();
  const source = useLoopySource(loopy.slug, loopy.workspace);
  const model = useMemo(() => graphDefinition(graph.graph), [graph.graph]);
  const marks = useMemo(() => definitionMarks(model), [model]);
  const inspected = model.nodes.find((node) => node.id === selected);

  const select = useNodeSelection(selected, (node) =>
    navigate({ search: (prev) => ({ ...prev, node }), replace: true }),
  );

  const showCode = panes !== "graph";
  const showGraph = panes !== "code";

  function paneToggle(pane: "code" | "graph") {
    const other = pane === "code" ? "graph" : "code";
    const shown = panes !== other;

    function toggle() {
      void navigate({
        search: (prev) => ({ ...prev, panes: shown ? other : undefined }),
        replace: true,
      });
    }

    return (
      <button type="button" className="text-btn text-xs" aria-pressed={shown} onClick={toggle}>
        <Icon name={pane} size={14} />
        {shown ? `Hide ${pane}` : `Show ${pane}`}
      </button>
    );
  }

  const toggles = (
    <span className="flex shrink-0 items-center">
      {paneToggle("code")}
      {paneToggle("graph")}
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
            graph={graph}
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

  return (
    <section className="table-card" aria-label="Runs of this loopy">
      <div className="panel-head">
        <h2>Runs</h2>
        <Link to="/runs" search={target} className="ml-auto text-xs">
          Filter all runs
        </Link>
      </div>
      <RunHistory filters={target} pageSize={RUN_ROWS} empty="No run yet." />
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
