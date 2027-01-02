import { executionKeySchema, type GraphRevisionView, isTerminalRun } from "@loopy/contract";
import { createFileRoute } from "@tanstack/react-router";
import { Schema } from "effect";
import { useMemo } from "react";
import { ErrorBanner } from "../components/error-banner";
import { RunHeader } from "../components/run/header";
import { RunSidePanel, RunViewPane } from "../components/run/run-panes";
import { RunTimeline } from "../components/run/timeline";
import { Load } from "../components/ui/load";
import { useClock } from "../lib/clock";
import { graphDefinition, graphForRun } from "../lib/graph";
import { useNodeSelection } from "../lib/node-selection";
import { useRunExecutions } from "../lib/pages";
import { focusOf, openItemTarget, RUN_VIEWS, scopeOf } from "../lib/run-focus";
import { runMarks } from "../lib/run-marks";
import { searchField } from "../lib/search";
import {
  useDefinition,
  useRunGraph,
  useRunSnapshot,
  useRunSource,
  useScopes,
} from "../lib/ui-data";
import type { RunDetails } from "../lib/view-models";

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

function Workspace(props: { snapshot: RunDetails; graph: GraphRevisionView; now: number }) {
  const { snapshot, graph, now } = props;
  const { runId } = Route.useParams();
  const { node: selected = null, item = null, view = "code" } = Route.useSearch();
  const navigate = Route.useNavigate();
  const source = useRunSource(runId, view !== "graph");
  const latest = useDefinition(snapshot.run.slug, snapshot.run.workspace);
  const definition = useMemo(() => graphDefinition(graph.graph), [graph.graph]);
  const selectedScope = selected ? scopeOf(definition, item, selected) : null;
  const { itemPage, extra, selection } = useRunExecutions(snapshot, item, selected, selectedScope);

  const { mapOwners } = definition;
  const rootScopes = useScopes(runId, mapOwners.has(undefined) ? [] : null);
  const nested = useScopes(runId, item?.length && mapOwners.has(item.at(-1)?.nodeId) ? item : null);

  const scopes = useMemo(
    () => (nested.length > 0 ? [...rootScopes, ...nested] : rootScopes),
    [rootScopes, nested],
  );

  const rootComplete = snapshot.nodeRunsNext === null;
  const itemComplete = itemPage?.next === null;

  const model = useMemo(
    () =>
      graphForRun(definition, {
        status: snapshot.run.status,
        nodeRuns: itemPage ? [...snapshot.nodeRuns, ...itemPage.items] : snapshot.nodeRuns,
        coverage: [
          { scope: [], complete: rootComplete },
          ...(item ? [{ scope: item, complete: itemComplete }] : []),
        ],
        selectedExecutions: extra,
      }),
    [
      definition,
      snapshot.run.status,
      snapshot.nodeRuns,
      itemPage,
      rootComplete,
      item,
      itemComplete,
      extra,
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
    const target = focus && openItemTarget(focus, definition, index);

    if (target) {
      setSearch(target);
    }
  };

  return (
    <>
      <RunHeader
        snapshot={snapshot}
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
          selection={selection}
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
  const done = snapshot.state === "ready" && isTerminalRun(snapshot.data.run.status);
  const now = useClock(done ? null : 1000);

  return (
    <div className="flex w-full flex-col gap-3 px-6 pt-5 pb-10 max-md:px-3">
      <Load value={snapshot} pending={<p className="text-muted">Loading run.</p>}>
        {(run) =>
          graph.state === "error" ? (
            // A missing revision must not hide the run itself.
            <>
              <RunHeader snapshot={run} olderThanLatest={false} now={now} onShowFailure={null} />
              <ErrorBanner error={graph.error} />
            </>
          ) : (
            <Load
              value={graph}
              pending={<p className="text-muted">Loading the graph this run pinned.</p>}
            >
              {(pinned) => <Workspace snapshot={run} graph={pinned} now={now} />}
            </Load>
          )
        }
      </Load>
    </div>
  );
}
