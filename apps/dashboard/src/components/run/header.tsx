import { isTerminalRun } from "@loopy/contract";
import { Link } from "@tanstack/react-router";
import { elapsed, runElapsed, timestamp } from "../../lib/format";
import type { RunDetails } from "../../lib/view-models";
import { isWaiting } from "../../lib/waiting";
import { Button } from "../button";
import { RunPill } from "../ui/status";
import { RunActions, RunPayload, Waiting } from "./header-parts";

export function RunHeader(props: {
  snapshot: RunDetails;
  olderThanLatest: boolean;
  now: number;
  onShowFailure: (() => void) | null;
}) {
  const { snapshot, olderThanLatest, now, onShowFailure } = props;
  const { run } = snapshot;

  return (
    <header className="space-y-3">
      <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-3">
        <div className="min-w-0">
          <h1 className="flex flex-wrap items-center gap-2.5">
            <Link
              to="/loopies/$slug"
              params={{ slug: run.slug }}
              search={{ workspace: run.workspace }}
              className="text-ink hover:text-active"
            >
              {run.slug}
            </Link>
            <RunPill run={run} />
          </h1>
          <p className="facts">
            <span>
              <span>Started</span>
              <time dateTime={run.createdAt}>{timestamp(run.createdAt)}</time>
            </span>
            <span>
              <span>{isTerminalRun(run.status) ? "Took" : "Elapsed"}</span>
              <span className="tabular-nums">{elapsed(runElapsed(run, now))}</span>
            </span>
            <span className="min-w-0">
              <span>Workspace</span>
              <code className="break-all">{run.workspace}</code>
            </span>
            <span>
              <span>Revision</span>
              <code title={run.revision}>{run.revision.slice(0, 8)}</code>
              {olderThanLatest && (
                <span className="ml-1.5 text-attention">older than the latest save</span>
              )}
            </span>
            <span>
              <span>Run</span>
              <code>{run.id}</code>
            </span>
            {run.owner && run.ownerStale && (
              <span title="Resume recovers the run from this owner">
                <span>Owner</span>
                <code className="text-attention">
                  {run.owner.pid === null
                    ? run.owner.host
                    : `pid ${run.owner.pid} on ${run.owner.host}`}
                  , stopped heartbeating
                </code>
              </span>
            )}
          </p>
        </div>
        <RunActions run={run} />
      </div>
      {snapshot.hasUncertainExecutions && (
        <p role="alert" className="text-sm text-attention">
          A step stopped before it finished, either because the run was cancelled or because its
          worker was lost. It may have had side effects. Check them before running it again.
        </p>
      )}
      {run.status === "pausing" && (
        <p className="text-sm text-muted">The run will pause after admitted work finishes.</p>
      )}
      {run.status === "cancelling" && (
        <p className="text-sm text-muted">
          Stopping running steps. Finally cleanup runs before the run ends.
        </p>
      )}
      {(run.status === "suspended" || run.status === "paused") && isWaiting(run) && (
        <Waiting run={run} now={now} />
      )}
      {run.status === "failed" && (
        <div
          role="alert"
          className="flex flex-wrap items-start gap-3 rounded-panel bg-danger-soft px-4 py-3 text-danger"
        >
          <pre className="min-w-0 flex-1 font-mono text-xs whitespace-pre-wrap">{run.error}</pre>
          {onShowFailure && (
            <Button small onClick={onShowFailure}>
              Show the failed node
            </Button>
          )}
        </div>
      )}
      <RunPayload run={run} />
    </header>
  );
}
