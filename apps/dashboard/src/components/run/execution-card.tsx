import { MAX_PREVIEW_BYTES } from "@loopy/contract";
import { useId, useState } from "react";
import { bytes, clockTime, elapsed, nodeElapsed, timestamp } from "../../lib/format";
import type { ExecutionRow } from "../../lib/view-models";
import { Countdown } from "../countdown";
import { StatusPill } from "../ui/status";
import { AttemptsTab, InputTab, LogsTab, OutputTab } from "./execution-tabs";

const TABS = ["output", "input", "attempts", "logs"] as const;

type Tab = (typeof TABS)[number];

const TAB_LABEL = {
  output: "Output",
  input: "Input",
  attempts: "Attempts",
  logs: "Logs",
} satisfies Record<Tab, string>;

/** The record's status, timing and error show at once; each tab loads when it opens. */
export function ExecutionCard(props: {
  runId: string;
  row: ExecutionRow;
  now: number;
  openOutput: boolean;
}) {
  const { runId, row, now, openOutput } = props;
  const { execution } = row;

  // A large output, such as a map's item array, waits for a click.
  const [tab, setTab] = useState<Tab | null>(
    openOutput &&
      execution.status === "succeeded" &&
      (row.truncatedOutputBytes ?? 0) <= MAX_PREVIEW_BYTES
      ? "output"
      : null,
  );

  const id = useId();

  return (
    <article className="rounded-panel border border-line">
      <header className="flex flex-wrap items-center gap-x-2.5 gap-y-1 px-3 pt-2.5 pb-2 text-xs">
        <StatusPill status={execution.status} small />
        <span className="text-muted tabular-nums">
          attempt {execution.attempt} of {execution.maxAttempts}
        </span>
        <span className="ml-auto text-muted tabular-nums" title={timestamp(execution.startedAt)}>
          {clockTime(execution.startedAt)}, {elapsed(nodeElapsed(execution, now))}
          {"endedAt" in execution ? "" : " so far"}
        </span>
      </header>
      {"error" in execution && execution.error !== undefined && (
        <pre
          role="alert"
          className="mx-3 mb-2 max-h-48 overflow-auto rounded-control bg-danger-soft px-2.5 py-2 font-mono text-xs whitespace-pre-wrap text-danger"
        >
          {execution.error.code}: {execution.error.message}
        </pre>
      )}
      {"nextRetryAt" in execution && (
        <p className="mx-3 mb-2 text-xs text-attention">
          Retries <Countdown at={execution.nextRetryAt} now={now} />
        </p>
      )}
      {"wakeAt" in execution && execution.wakeAt !== null && (
        <p className="mx-3 mb-2 text-xs text-attention">
          Wakes <Countdown at={execution.wakeAt} now={now} />
        </p>
      )}
      <div
        role="tablist"
        aria-label="Execution details"
        className="flex gap-0.5 border-t border-line px-2 pt-1.5"
      >
        {TABS.map((name) => (
          <button
            key={name}
            type="button"
            role="tab"
            id={`${id}-${name}`}
            aria-selected={tab === name}
            aria-controls={`${id}-panel`}
            onClick={() => setTab(tab === name ? null : name)}
            className="h-7 cursor-pointer rounded-control px-2 text-xs text-muted hover:bg-raised hover:text-ink aria-selected:bg-raised aria-selected:text-ink"
          >
            {TAB_LABEL[name]}
            {name === "output" && row.truncatedOutputBytes !== null && (
              <span className="ml-1 text-faint">{bytes(row.truncatedOutputBytes)}</span>
            )}
          </button>
        ))}
      </div>
      {tab !== null && (
        <div
          role="tabpanel"
          id={`${id}-panel`}
          aria-labelledby={`${id}-${tab}`}
          className="px-3 pt-2 pb-3"
        >
          {tab === "output" && <OutputTab runId={runId} row={row} />}
          {tab === "input" && <InputTab runId={runId} execution={execution} />}
          {tab === "attempts" && <AttemptsTab runId={runId} execution={execution} now={now} />}
          {tab === "logs" && <LogsTab runId={runId} execution={execution} />}
        </div>
      )}
      <p className="sr-only">Receipt {execution.receipt}</p>
    </article>
  );
}
