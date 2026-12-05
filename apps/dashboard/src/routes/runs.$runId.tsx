import {
  executionKeySchema,
  type GraphRevisionView,
  type RunSnapshotView,
  type ScopeCountsView,
} from "@loopy/contract";
import { createFileRoute } from "@tanstack/react-router";
import { Schema } from "effect";
import { useMemo } from "react";
import { ErrorBanner } from "../components/error-banner";
import { RunHeader } from "../components/run/header";
import { RunSidePanel, RunViewPane } from "../components/run/run-panes";
import { RunTimeline } from "../components/run/timeline";
import { Load } from "../components/ui/load";
import { useClock } from "../lib/clock";
import { graphModel } from "../lib/graph";
import { layoutGraph } from "../lib/graph-layout";
import { useNodeSelection } from "../lib/node-selection";
import { useExecutions } from "../lib/pages";
import { focusOf, openItemTarget, RUN_VIEWS, scopeOf } from "../lib/run-focus";
import { runMarks } from "../lib/run-marks";
import { searchField } from "../lib/search";
import {
  useLoopyGraph,
  useRunGraph,
  useRunSnapshot,
  useRunSource,
  useScopes,
} from "../lib/ui-data";

/** Unknown values in a pasted URL fall back to the default view instead of an error page. */
const searchSchema = Schema.Struct({
  node: searchField(Schema.String),
  item: searchField(executionKeySchema.fields.scope),
  view: searchField(Schema.Literals(RUN_VIEWS)),
});

export const Route = createFileRoute("/runs/$runId")({
  validateSearch: Schema.decodeUnknownSync(searchSchema),
  component: RunPage,
});

function Workspace(props: {
  snapshot: RunSnapshotView;
  graph: GraphRevisionView;
  rootScopes: ScopeCountsView[];
  now: number;
}) {
  const { snapshot, graph, rootScopes, now } = props;
  const { runId } = Route.useParams();
  const { node: selected = null, item = null, view = "code" } = Route.useSearch();
  const navigate = Route.useNavigate();
  const source = useRunSource(runId);
  const latest = useLoopyGraph(snapshot.run.slug, snapshot.run.workspace);
  const itemPage = useExecutions(runId, item === null ? null : { scope: item });
  const nested = useScopes(runId, item ?? []);

  const itemRuns = useMemo(
    () =>
      item && itemPage.state === "ready" ? itemPage.data.rows.map((row) => row.execution) : [],
    [item, itemPage],
  );

  const scopes = useMemo(
    () => (item && nested.state === "ready" ? [...rootScopes, ...nested.data] : rootScopes),
    [item, rootScopes, nested],
  );

  const nodeRuns = useMemo(
    () => [...snapshot.nodeRuns, ...itemRuns],
    [snapshot.nodeRuns, itemRuns],
  );

  const definition = useMemo(() => graphModel(graph.graph, null), [graph.graph]);
  const layout = useMemo(() => layoutGraph(definition), [definition]);

  // The snapshot and the item page are bounded, so the selected node's own first page fills in
  // a node they cut off. NodePanel asks for the same page, so this adds no request.
  const selectedScope =
    selected !== null && graph.graph.nodes.some((node) => node.id === selected)
      ? scopeOf(definition, item, selected)
      : null;

  const selectedPage = useExecutions(
    runId,
    selected !== null && selectedScope !== null ? { scope: selectedScope, nodeId: selected } : null,
  );

  const selectedExecutions = useMemo(
    () =>
      selectedPage.state === "ready" ? selectedPage.data.rows.map((row) => row.execution) : [],
    [selectedPage],
  );

  const rootComplete = snapshot.nodeRunsNext === null;
  const itemComplete = itemPage.state === "ready" && itemPage.data.complete;

  const model = useMemo(
    () =>
      graphModel(graph.graph, {
        status: snapshot.run.status,
        nodeRuns,
        coverage: [
          { scope: [], complete: rootComplete },
          ...(item ? [{ scope: item, complete: itemComplete }] : []),
        ],
        selectedExecutions,
      }),
    [
      graph.graph,
      snapshot.run.status,
      nodeRuns,
      rootComplete,
      item,
      itemComplete,
      selectedExecutions,
    ],
  );

  const marks = useMemo(
    () => runMarks({ model, itemOpen: item !== null, scopes, now }),
    [model, item, scopes, now],
  );

  const setSearch = (patch: Partial<Schema.Schema.Type<typeof searchSchema>>) =>
    void navigate({ search: (prev) => ({ ...prev, ...patch }), replace: true });

  const select = useNodeSelection(selected, (node) => setSearch({ node }));
  const inspected = model.nodes.find((node) => node.id === selected);

  const failed = model.nodes.find(
    (node) => node.state.kind === "ran" && node.state.status === "failed",
  );

  const focus = selected ? focusOf(definition, item, selected) : null;

  const openItem = (index: number) => {
    const target = focus && openItemTarget(focus, graph.graph, index);

    if (target) {
      setSearch(target);
    }
  };

  return (
    <>
      <RunHeader
        snapshot={snapshot}
        graph={graph.graph}
        revision={graph.revision}
        olderThanLatest={latest.state === "ready" && latest.data.revision !== graph.revision}
        now={now}
        onShowFailure={failed ? () => select(failed.id) : null}
      />
      {model.orphans.length > 0 && (
        <p role="alert" className="text-xs text-danger">
          {model.orphans.length} execution records name nodes missing from this revision, so the
          code and graph do not match the run.
        </p>
      )}
      <div className="grid gap-3 lg:grid-cols-[minmax(0,1fr)_380px]">
        <RunViewPane
          view={view}
          onView={(next) => setSearch({ view: next === "code" ? undefined : next })}
          item={item}
          onCloseItem={() => setSearch({ item: undefined })}
          source={source}
          graph={graph}
          model={model}
          layout={layout}
          marks={marks}
          selected={selected}
          onSelect={select}
        />
        <RunSidePanel
          runId={runId}
          snapshot={snapshot}
          model={model}
          marks={marks}
          scopes={scopes}
          inspected={inspected}
          selectedScope={selectedScope}
          focus={focus}
          item={item}
          onSelect={select}
          onOpenItem={openItem}
          now={now}
        />
      </div>
      <RunTimeline
        run={snapshot.run}
        nodes={model.nodes}
        partial={model.historyIncomplete}
        selected={selected}
        onSelect={select}
        now={now}
      />
    </>
  );
}

function RunPage() {
  const { runId } = Route.useParams();
  const snapshot = useRunSnapshot(runId);
  const graph = useRunGraph(runId);
  const rootScopes = useScopes(runId, []);
  const scopes = rootScopes.state === "ready" ? rootScopes.data : [];
  const now = useClock();

  return (
    <div className="flex w-full flex-col gap-3 px-6 pt-5 pb-10 max-md:px-3">
      <Load value={snapshot} pending={<p className="text-muted">Loading run.</p>}>
        {(run) =>
          graph.state === "error" ? (
            // A missing revision must not hide the run itself.
            <>
              <RunHeader
                snapshot={run}
                graph={null}
                revision={null}
                olderThanLatest={false}
                now={now}
                onShowFailure={null}
              />
              <ErrorBanner error={graph.error} />
            </>
          ) : (
            <Load
              value={graph}
              pending={<p className="text-muted">Loading the graph this run pinned.</p>}
            >
              {(pinned) => (
                <Workspace snapshot={run} graph={pinned} rootScopes={scopes} now={now} />
              )}
            </Load>
          )
        }
      </Load>
    </div>
  );
}
