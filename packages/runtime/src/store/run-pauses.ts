import { type CancelRequest, isTerminalRun, type WakeError } from "@loopy/core";
import type { SqlContext, SqlWrite } from "./context";
import type { RunRow } from "./rows";
import { emitRun, isStale, readRun, releaseOwner } from "./runs";

export function pauseRun(write: SqlWrite, runId: string): WakeError | undefined {
  const row = readRun(write, runId);

  if (!row) {
    return "not_found";
  }

  // Cancellation wins over a pause, and a cancelling run is never parked.
  if (isTerminalRun(row.status) || row.status === "cancelling") {
    return "not_claimable";
  }

  const stale = isStale(write, row, write.now);

  if (stale) {
    releaseOwner(write, row);
  }

  if (row.status === "paused" || row.status === "pausing") {
    return;
  }

  const status = row.owner_token === null || stale ? "paused" : "pausing";
  write.db
    .query("UPDATE runs SET status=?,wake_at=NULL,updated_at=? WHERE id=?")
    .run(status, write.at, runId);
  emitRun(write, runId, status === "paused" ? "paused" : "pause_requested");
}

// A crashed owner cannot acknowledge the pause. Resume will reconcile any outstanding receipt.
export function stalePauses(ctx: SqlContext, now: number) {
  return ctx.db
    .query<RunRow, []>("SELECT * FROM runs WHERE status='pausing'")
    .all()
    .filter((row) => isStale(ctx, row, now));
}

export function recoverPauses(write: SqlWrite): void {
  for (const row of stalePauses(write, write.now)) {
    releaseOwner(write, row);
  }
}

export function requestCancel(write: SqlWrite, runId: string): CancelRequest {
  const row = readRun(write, runId);

  if (!row) {
    return { kind: "rejected", code: "not_found" };
  }

  if (isTerminalRun(row.status)) {
    return { kind: "rejected", code: "not_claimable" };
  }

  if (row.status === "cancelling") {
    return { kind: "cancelling" };
  }

  const stale = isStale(write, row, write.now);

  if (stale) {
    releaseOwner(write, row);
  }

  const started =
    write.db
      .query<{ found: number }, [string]>("SELECT 1 AS found FROM node_runs WHERE run_id=? LIMIT 1")
      .get(runId) !== null;

  // Nothing ran and no host holds the run, so there is no attempt to stop or cleanup to run.
  if (!started && (row.owner_token === null || stale)) {
    write.db
      .query("UPDATE runs SET status='cancelled',wake_at=NULL,updated_at=? WHERE id=?")
      .run(write.at, runId);
    emitRun(write, runId, "finished");

    return { kind: "cancelled" };
  }

  // The owner keeps its lease and sees the new status on its next turn.
  write.db
    .query("UPDATE runs SET status='cancelling',wake_at=NULL,updated_at=? WHERE id=?")
    .run(write.at, runId);
  emitRun(write, runId, "cancel_requested");

  return { kind: "cancelling" };
}
