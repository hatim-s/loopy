import { executionKeyString, type LogSummaryView, type NodeRun } from "@loopy/contract";
import { memo, type ReactNode, useState } from "react";
import { bytes, clockTime, elapsed, nodeElapsed, timestamp } from "../../lib/format";
import { useLogPages } from "../../lib/pages";
import { useExecution } from "../../lib/ui-data";
import type { ExecutionRow } from "../../lib/view-models";
import { JsonBlock } from "../json-preview";
import { LogDetail, LogMessage } from "../observability/log-table";
import { Load } from "../ui/load";
import { PagerFoot, ScanNote } from "../ui/pager";
import { LevelPill, StatusPill } from "../ui/status";

function Pending({ children }: { children: ReactNode }) {
  return <p className="text-xs text-muted">{children}</p>;
}

// The output comes from the list row when it fits inline, else from the execution detail.
export function OutputTab({ runId, row }: { runId: string; row: ExecutionRow }) {
  const { execution, truncatedOutputBytes } = row;

  const detail = useExecution(
    runId,
    truncatedOutputBytes === null ? null : executionKeyString(execution.key),
  );

  if (execution.status !== "succeeded") {
    return <Pending>Only a succeeded execution has an output.</Pending>;
  }

  if (truncatedOutputBytes === null) {
    return <JsonBlock value={execution.output} />;
  }

  return (
    <Load
      value={detail}
      pending={<Pending>Loading the full output, {bytes(truncatedOutputBytes)}.</Pending>}
    >
      {(data) => (data.node.status === "succeeded" ? <JsonBlock value={data.node.output} /> : null)}
    </Load>
  );
}

export function InputTab({ runId, execution }: { runId: string; execution: NodeRun }) {
  const detail = useExecution(runId, executionKeyString(execution.key));

  return (
    <Load value={detail} pending={<Pending>Loading the input.</Pending>}>
      {(data) => {
        const input = data.node.inputView;

        switch (input?.state) {
          case "available": {
            return <JsonBlock value={input.value} />;
          }

          case "truncated": {
            return (
              <Pending>
                The input was {bytes(input.bytes)}, over the inline limit, so the daemon kept only
                its size.
              </Pending>
            );
          }

          case undefined: {
            return (
              <Pending>The daemon did not record the resolved input for this execution.</Pending>
            );
          }
        }
      }}
    </Load>
  );
}

export function AttemptsTab({
  runId,
  execution,
  now,
}: {
  runId: string;
  execution: NodeRun;
  now: number;
}) {
  const detail = useExecution(runId, executionKeyString(execution.key));

  return (
    <Load value={detail} pending={<Pending>Loading attempts.</Pending>}>
      {(data) => (
        <>
          <ol className="grid gap-1.5">
            {[...data.attempts]
              .sort((a, b) => a.attempt - b.attempt)
              .map((attempt) => (
                <li
                  key={attempt.attempt}
                  className="rounded-control border border-line px-2.5 py-2 text-xs"
                >
                  <span className="flex items-center gap-2">
                    <span className="font-medium">Attempt {attempt.attempt}</span>
                    <StatusPill status={attempt.status} small />
                    <span
                      className="ml-auto text-muted tabular-nums"
                      title={timestamp(attempt.startedAt)}
                    >
                      {clockTime(attempt.startedAt)}
                      {"endedAt" in attempt && `, ${elapsed(nodeElapsed(attempt, now))}`}
                    </span>
                  </span>
                  {"error" in attempt && attempt.error !== undefined && (
                    <p className="mt-1 font-mono whitespace-pre-wrap text-danger">
                      {attempt.error.code}: {attempt.error.message}
                    </p>
                  )}
                </li>
              ))}
          </ol>
          {data.attemptsIncomplete && (
            <Pending>
              Earlier attempts were not stored, so this list may start after attempt 1.
            </Pending>
          )}
        </>
      )}
    </Load>
  );
}

// A line opens to the stored record, because pages carry a bounded message.
const LogLine = memo(function LogLine({ log, attempt }: { log: LogSummaryView; attempt: number }) {
  const [open, setOpen] = useState(false);

  return (
    <li>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="grid w-full cursor-pointer grid-cols-[auto_auto_minmax(0,1fr)] items-baseline gap-2 rounded-control text-left hover:bg-raised"
      >
        <time dateTime={log.at} className="text-muted tabular-nums">
          {clockTime(log.at)}
        </time>
        <LevelPill level={log.level} />
        <span className="line-clamp-3 break-words whitespace-pre-wrap">
          {log.attempt !== attempt && <span className="text-faint">try {log.attempt} </span>}
          <LogMessage log={log} />
        </span>
      </button>
      {open && (
        <div className="mt-1 mb-2 rounded-control bg-sunken px-2.5 py-2">
          <LogDetail log={log} />
        </div>
      )}
    </li>
  );
});

/**
 * The execution's lines, 50 a page, oldest first within the page. A selective filter scans a
 * bounded window, so an empty page with older pages is a search still in progress, not silence.
 */
export function LogsTab({ runId, execution }: { runId: string; execution: NodeRun }) {
  const tail = execution.status === "running" || execution.status === "retrying";

  const pager = useLogPages({
    runId,
    executionKey: executionKeyString(execution.key),
    tail,
  });

  return (
    <Load value={pager} pending={<Pending>Loading logs.</Pending>}>
      {(page) => {
        if (page.rows.length === 0 && !page.hasNext && !page.hasPrevious) {
          return <Pending>{tail ? "Waiting for logs." : "This execution wrote no logs."}</Pending>;
        }

        return (
          <>
            {page.rows.length === 0 ? (
              <Pending>
                {page.hasNext
                  ? "No line on this page. Older pages continue the search."
                  : "No older lines."}
              </Pending>
            ) : (
              <ol className="grid gap-1 font-mono text-xs">
                {[...page.rows].reverse().map((log) => (
                  <LogLine key={log.id} log={log} attempt={execution.attempt} />
                ))}
              </ol>
            )}
            <div className="-mx-3 mt-2 -mb-3">
              <PagerFoot pager={pager} noun="lines">
                <ScanNote scan={page} noun="lines" />
              </PagerFoot>
            </div>
          </>
        );
      }}
    </Load>
  );
}
