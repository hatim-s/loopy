import { type CancelRequest, isTerminalRun, type WakeError } from "@loopy/core";
import type { SqlContext, SqlWrite } from "./context";
import { isStale, LEASE_COLUMNS, type LeaseRow, readLease, releaseOwner, updateRun } from "./runs";

export function pauseRun(write: SqlWrite, runId: string): WakeError | undefined {
  const row = readLease(write, runId);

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
  updateRun(
    write,
    runId,
    status === "paused" ? "paused" : "pause_requested",
    "UPDATE runs SET status=?,wake_at=NULL,updated_at=? WHERE id=?",
    status,
    write.at,
  );

  return undefined;
}

// A crashed owner cannot acknowledge the pause. Resume will reconcile any outstanding receipt.
export function stalePauses(ctx: SqlContext, now: number) {
  return ctx.db
    .query<LeaseRow, []>(`SELECT ${LEASE_COLUMNS} FROM runs WHERE status='pausing'`)
    .all()
    .filter((row) => isStale(ctx, row, now));
}

export function recoverPauses(write: SqlWrite): void {
  for (const row of stalePauses(write, write.now)) {
    releaseOwner(write, row);
  }
}

export function requestCancel(write: SqlWrite, runId: string): CancelRequest {
  const row = readLease(write, runId);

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

  // Nothing ran and no host holds the run, so there is no attempt to stop or cleanup to run.
  const immediate =
    (row.owner_token === null || stale) &&
    !write.db.query("SELECT 1 FROM node_runs WHERE run_id=? LIMIT 1").get(runId);

  // The owner keeps its lease and sees the new status on its next turn.
  const status = immediate ? "cancelled" : "cancelling";
  updateRun(
    write,
    runId,
    immediate ? "finished" : "cancel_requested",
    "UPDATE runs SET status=?,wake_at=NULL,updated_at=? WHERE id=?",
    status,
    write.at,
  );

  return { kind: status };
}
