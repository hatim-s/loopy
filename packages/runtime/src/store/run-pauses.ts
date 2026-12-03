import { isTerminalRun, type WakeError } from "@loopy/core";
import type { SqlWrite } from "./context";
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
export function recoverPauses(write: SqlWrite): void {
  for (const row of write.db.query<RunRow, []>("SELECT * FROM runs WHERE status='pausing'").all()) {
    if (isStale(write, row, write.now)) {
      releaseOwner(write, row);
    }
  }
}
