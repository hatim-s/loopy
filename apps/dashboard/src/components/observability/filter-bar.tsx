import { LOG_LEVELS, RUNTIME_EVENT_ENTITIES, runStatusSchema } from "@loopy/contract";
import { useState } from "react";
import { DEFAULT_PERIOD, PERIOD_OPTIONS, type Period } from "../../lib/period";
import { statusWord } from "../../lib/status";
import type { ObservabilitySearch } from "../../routes/observability";
import { LoopySelect } from "../loopy-select";
import { Segmented } from "../ui/segmented";

const RUN_STATUSES = runStatusSchema.literals;

// Suspended covers runs held on a hook and runs sleeping on a timer.
function runStatusLabel(status: (typeof RUN_STATUSES)[number]): string {
  return status === "suspended" ? "Suspended or awaiting" : statusWord(status);
}

function TextFilter(props: {
  label: string;
  value: string | undefined;
  onCommit: (value: string | undefined) => void;
  mono?: boolean;
  width: string;
}) {
  const { label, value, onCommit, mono = false, width } = props;
  const [draft, setDraft] = useState(value ?? "");

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        onCommit(draft.trim() || undefined);
      }}
    >
      <input
        type="search"
        className={`field ${mono ? "field-mono" : ""} ${width}`}
        placeholder={label}
        aria-label={label}
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={() => onCommit(draft.trim() || undefined)}
      />
    </form>
  );
}

export function ObservabilityFilterBar(props: {
  tab: "logs" | "events";
  period: Period;
  search: ObservabilitySearch;
  tail: boolean;
  onTail: (next: boolean) => void;
  onFilter: (patch: Partial<ObservabilitySearch>) => void;
}) {
  const { tab, period, search, tail, onTail, onFilter } = props;

  return (
    <div className="table-bar">
      <LoopySelect
        value={{ slug: search.slug, workspace: search.workspace }}
        onChange={(target) => onFilter({ slug: target.slug, workspace: target.workspace })}
      />
      <select
        className="field"
        aria-label="Run status"
        value={search.status ?? ""}
        onChange={(event) =>
          onFilter({ status: RUN_STATUSES.find((status) => status === event.target.value) })
        }
      >
        <option value="">Any run status</option>
        {RUN_STATUSES.map((status) => (
          <option key={status} value={status}>
            {runStatusLabel(status)}
          </option>
        ))}
      </select>
      <TextFilter
        key={`run:${search.runId}`}
        label="Run id"
        value={search.runId}
        mono
        width="w-40"
        onCommit={(runId) => onFilter({ runId })}
      />
      <TextFilter
        key={`node:${search.nodeId}`}
        label="Node id"
        value={search.nodeId}
        mono
        width="w-36"
        onCommit={(nodeId) => onFilter({ nodeId })}
      />
      {tab === "logs" ? (
        <>
          <Segmented
            label="Level"
            value={search.level ?? "all"}
            options={[
              { value: "all", label: "All" },
              ...LOG_LEVELS.map((level) => ({
                value: level,
                label: level[0]?.toUpperCase() + level.slice(1),
              })),
            ]}
            onChange={(level) => onFilter({ level: level === "all" ? undefined : level })}
          />
          <TextFilter
            key={`text:${search.text}`}
            label="Search messages"
            value={search.text}
            width="w-56"
            onCommit={(text) => onFilter({ text })}
          />
        </>
      ) : (
        <>
          <select
            className="field"
            aria-label="Entity"
            value={search.entity ?? ""}
            onChange={(event) =>
              onFilter({
                entity: RUNTIME_EVENT_ENTITIES.find((entity) => entity === event.target.value),
              })
            }
          >
            <option value="">Any entity</option>
            {RUNTIME_EVENT_ENTITIES.map((entity) => (
              <option key={entity} value={entity}>
                {entity}
              </option>
            ))}
          </select>
          <TextFilter
            key={`kind:${search.kind}`}
            label="Event kind"
            value={search.kind}
            mono
            width="w-40"
            onCommit={(kind) => onFilter({ kind })}
          />
          {search.txn && (
            <button
              type="button"
              className="pill pill-outline cursor-pointer"
              onClick={() => onFilter({ txn: undefined })}
            >
              Transaction {search.txn.slice(0, 8)} <span aria-hidden="true">×</span>
              <span className="sr-only">, clear</span>
            </button>
          )}
        </>
      )}
      <span className="flex-1" />
      <Segmented
        label="Window"
        value={period}
        options={PERIOD_OPTIONS}
        onChange={(value) => onFilter({ period: value === DEFAULT_PERIOD ? undefined : value })}
      />
      {tab === "logs" && (
        <label className="flex items-center gap-2 text-xs text-muted">
          <button
            type="button"
            role="switch"
            className="switch"
            aria-checked={tail}
            onClick={() => onTail(!tail)}
          >
            <span />
          </button>
          Follow new lines
        </label>
      )}
    </div>
  );
}
