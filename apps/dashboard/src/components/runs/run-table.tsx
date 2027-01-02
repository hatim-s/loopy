import type { RunView } from "@loopy/contract";
import { Link } from "@tanstack/react-router";
import { memo } from "react";
import { useClock } from "../../lib/clock";
import { ago, bytes, elapsed, runElapsed, shortId, timestamp } from "../../lib/format";
import { useRunPages } from "../../lib/pages";
import { STALE_OWNER_LABEL } from "../../lib/status";
import type { RunListFilters } from "../../lib/view-models";
import { TimeStamp } from "../time-stamp";
import { Load, Note } from "../ui/load";
import { PagerFoot } from "../ui/pager";
import { RunPill } from "../ui/status";

const PREVIEW = 120;

function summary(run: RunView) {
  switch (run.status) {
    case "failed":
      return { text: run.error.split("\n", 1)[0] ?? run.error, tone: "text-danger" };
    case "succeeded": {
      const truncated = run.truncatedFields?.output;

      if (truncated !== undefined) {
        return { text: `Output is ${bytes(truncated)}. Open the run to load it.` };
      }

      const text = JSON.stringify(run.output);

      return { text: text === "null" ? "Output: null" : text.slice(0, PREVIEW) };
    }

    case "suspended":
      return run.waitingOn
        ? { text: `Waiting on ${run.waitingOn.hook}`, tone: "text-attention" }
        : {
            text:
              run.wakeAt === null
                ? "Suspended with no wake time"
                : `Sleeping until ${timestamp(run.wakeAt)}`,
          };
    case "cancelled":
      return { text: "Cancelled" };
    case "paused":
      return { text: "Ready to resume" };
    default:
      return {
        text: run.ownerStale
          ? STALE_OWNER_LABEL
          : run.status === "pausing"
            ? "Finishing admitted work"
            : "In progress",
      };
  }
}

// The clock changes every second. A run's output only needs formatting when the run changes.
const Result = memo(function Result({ run }: { run: RunView }) {
  const { text, tone = "text-muted" } = summary(run);

  return (
    <td className={`max-w-[28rem] truncate font-mono text-xs ${tone}`} title={text}>
      {text}
    </td>
  );
});

export function RunTable(props: {
  runs: RunView[];
  now: number;
  withLoopy: boolean;
  busy?: boolean;
  compact?: boolean;
}) {
  const { runs, now, withLoopy, busy = false, compact = false } = props;

  return (
    <div className="table-scroll">
      <table className={`data ${busy ? "busy" : ""}`}>
        <thead>
          <tr>
            <th scope="col" className="w-36">
              Status
            </th>
            {withLoopy && <th scope="col">Loopy</th>}
            <th scope="col" className="w-28">
              Run
            </th>
            <th scope="col" className={compact ? "w-24" : "w-56"}>
              Started
            </th>
            {!compact && (
              <th scope="col" className="num w-24">
                Duration
              </th>
            )}
            <th scope="col">Result</th>
          </tr>
        </thead>
        <tbody>
          {runs.map((run) => (
            <tr key={run.id}>
              <td>
                <RunPill run={run} />
              </td>
              {withLoopy && (
                <td className="max-w-56">
                  <span className="cell-main">{run.slug}</span>
                </td>
              )}
              <td>
                <Link
                  to="/runs/$runId"
                  params={{ runId: run.id }}
                  className="row-link font-mono text-xs"
                  aria-label={`Run ${run.id} of ${run.slug}`}
                >
                  <span className="inline-block max-w-[14ch] truncate align-bottom">
                    {shortId(run.id)}
                  </span>
                </Link>
              </td>
              <td>
                {compact ? (
                  <time dateTime={run.createdAt} className="text-xs whitespace-nowrap text-muted">
                    {ago(run.createdAt, now)}
                  </time>
                ) : (
                  <TimeStamp at={run.createdAt} now={now} />
                )}
              </td>
              {!compact && <td className="num">{elapsed(runElapsed(run, now))}</td>}
              <Result run={run} />
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function RunHistory(props: { filters: RunListFilters; pageSize: number; empty: string }) {
  const { filters, pageSize, empty } = props;
  const pager = useRunPages(filters, pageSize);
  const now = useClock();

  return (
    <Load value={pager} pending={<Note>Loading runs.</Note>}>
      {(page, fetching) => (
        <>
          {page.rows.length === 0 ? (
            <Note>{empty}</Note>
          ) : (
            <RunTable
              runs={page.rows}
              now={now}
              withLoopy={filters.slug === undefined}
              busy={fetching}
            />
          )}
          <PagerFoot pager={pager} noun="runs">
            Newest first
          </PagerFoot>
        </>
      )}
    </Load>
  );
}
