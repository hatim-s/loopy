import { LOG_LEVELS, RUNTIME_EVENT_ENTITIES, runStatusSchema } from "@loopy/contract";
import { createFileRoute } from "@tanstack/react-router";
import { Schema } from "effect";
import { useState } from "react";
import { EventDrawer, EventTable } from "../components/observability/event-table";
import { ObservabilityFilterBar } from "../components/observability/filter-bar";
import { LogTable } from "../components/observability/log-table";
import { Load, Note } from "../components/ui/load";
import { PagerFoot, ScanNote } from "../components/ui/pager";
import { useEventPages, useLogPages } from "../lib/pages";
import { DEFAULT_PERIOD, PERIODS, type Period } from "../lib/period";
import { searchField } from "../lib/search";
import type { EventFilters, LogFilters } from "../lib/view-models";

/**
 * One URL search object for both tabs, so a filter set in Logs still applies in Runtime
 * events. Unknown values in a pasted URL fall back to defaults instead of an error page.
 */
const searchSchema = Schema.Struct({
  tab: searchField(Schema.Literals(["logs", "events"])),
  period: searchField(Schema.Literals(PERIODS)),
  slug: searchField(Schema.String),
  workspace: searchField(Schema.String),
  runId: searchField(Schema.String),
  nodeId: searchField(Schema.String),
  status: searchField(runStatusSchema),
  level: searchField(Schema.Literals(LOG_LEVELS)),
  text: searchField(Schema.String),
  entity: searchField(Schema.Literals(RUNTIME_EVENT_ENTITIES)),
  kind: searchField(Schema.String),
  txn: searchField(Schema.String),
  event: searchField(Schema.Int),
});

export type ObservabilitySearch = Schema.Schema.Type<typeof searchSchema>;

export const Route = createFileRoute("/observability")({
  validateSearch: Schema.decodeUnknownSync(searchSchema),
  component: ObservabilityPage,
});

function Logs({ filters }: { filters: LogFilters }) {
  const pager = useLogPages(filters);

  return (
    <Load value={pager} pending={<Note>Loading logs.</Note>}>
      {(page, fetching) => (
        <>
          {page.rows.length === 0 ? (
            <Note>No log line matches these filters on this page.</Note>
          ) : (
            <LogTable rows={page.rows} busy={fetching} withRun={filters.runId === undefined} />
          )}
          <PagerFoot pager={pager} noun="lines">
            <ScanNote scan={page} noun="lines" />
          </PagerFoot>
        </>
      )}
    </Load>
  );
}

function Events({
  filters,
  open,
  onOpen,
  onFilter,
}: {
  filters: EventFilters;
  open: number | null;
  onOpen: (sequence: number | null) => void;
  onFilter: (patch: Partial<ObservabilitySearch>) => void;
}) {
  const pager = useEventPages(filters);

  return (
    <Load value={pager} pending={<Note>Loading events.</Note>}>
      {(page, fetching) => {
        const row = page.rows.find((event) => event.sequence === open);

        return (
          <div className={row ? "grid grid-cols-1 xl:grid-cols-[minmax(0,1fr)_400px]" : ""}>
            <div className="min-w-0">
              {page.rows.length === 0 ? (
                <Note>No event matches these filters on this page.</Note>
              ) : (
                <EventTable rows={page.rows} busy={fetching} open={open} onOpen={onOpen} />
              )}
              <PagerFoot pager={pager} noun="events">
                <ScanNote scan={page} noun="events" />
              </PagerFoot>
            </div>
            {row && (
              <div className="border-line xl:border-l">
                <EventDrawer
                  row={row}
                  onClose={() => onOpen(null)}
                  onSameTxn={(txn) => onFilter({ txn, event: undefined })}
                  onRunEvents={(runId) => onFilter({ runId, event: undefined })}
                />
              </div>
            )}
          </div>
        );
      }}
    </Load>
  );
}

function ObservabilityPage() {
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  const [tail, setTail] = useState(true);
  const tab = search.tab ?? "logs";
  const period: Period = search.period ?? DEFAULT_PERIOD;

  const set = (patch: Partial<ObservabilitySearch>) =>
    void navigate({ search: (prev) => ({ ...prev, ...patch }), replace: true });

  const shared = {
    period,
    slug: search.slug,
    workspace: search.workspace,
    runId: search.runId,
    nodeId: search.nodeId,
    status: search.status,
  };

  const logFilters: LogFilters = {
    ...shared,
    level: search.level,
    text: search.text,
    tail,
  };

  const eventFilters: EventFilters = {
    ...shared,
    entity: search.entity,
    kind: search.kind,
    txn: search.txn,
  };

  return (
    <div className="content space-y-4">
      <div className="page-head mb-1">
        <div>
          <h1>Logs and events</h1>
          <p className="lede">
            Log lines from every run, and the daemon's runtime events in commit order. Filters apply
            to both tabs; details load when a row opens.
          </p>
        </div>
      </div>
      <div role="tablist" aria-label="Feed" className="tabs">
        <button
          type="button"
          role="tab"
          aria-selected={tab === "logs"}
          onClick={() => set({ tab: undefined })}
        >
          Logs
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "events"}
          onClick={() => set({ tab: "events" })}
        >
          Runtime events
        </button>
      </div>
      <section className="table-card" aria-label={tab === "logs" ? "Logs" : "Runtime events"}>
        <ObservabilityFilterBar
          tab={tab}
          period={period}
          search={search}
          tail={tail}
          onTail={setTail}
          onFilter={set}
        />
        {tab === "logs" ? (
          <Logs filters={logFilters} />
        ) : (
          <Events
            filters={eventFilters}
            open={search.event ?? null}
            onOpen={(event) => set({ event: event ?? undefined })}
            onFilter={set}
          />
        )}
      </section>
    </div>
  );
}
