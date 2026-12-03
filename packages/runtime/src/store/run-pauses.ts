import { isTerminalRun, type WakeError } from "@loopy/core";
import type { SqlContext, SqlWrite } from "./context";
import type { RunRow } from "./rows";
import { emitRun, isStale, readRun, releaseOwner } from "./runs";

export function pauseRun(write: SqlWrite, runId: string): WakeError | undefined {
  const row = readRun(write, runId);

  if (!row) {
    return "not_found";
  }

  if (isTerminalRun(row.status)) {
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
