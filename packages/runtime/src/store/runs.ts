import {
  isTerminalRun,
  OwnershipError,
  type RunOutcome,
  type RunRecord,
  type RuntimeEvent,
  type WakeError,
} from "@loopy/core";
import type { SqlContext, SqlWrite } from "./context";
import { emit } from "./events";
import { StoreRejectedError } from "./operation";
import { leaseExpiresAt } from "./owner-policy";
import { type RunRow, rowToRun } from "./rows";
import { normalizeRun, utc } from "./timestamps";

const RELEASE = `UPDATE runs SET wake_at=CASE status WHEN 'running' THEN ? WHEN 'pausing' THEN NULL ELSE wake_at END,
  status=CASE status WHEN 'running' THEN 'suspended' WHEN 'pausing' THEN 'paused' ELSE status END,
  owner_token=NULL,owner_pid=NULL,owner_host=NULL,heartbeat_at=NULL,updated_at=? WHERE id=? AND owner_token=?`;

const WAKE = `UPDATE runs SET status=CASE status WHEN 'paused' THEN 'suspended' ELSE status END,
  wake_at=?,updated_at=? WHERE id=?`;

export function readRun(ctx: SqlContext, runId: string): RunRow | undefined {
  return ctx.db.query<RunRow, [string]>("SELECT * FROM runs WHERE id=?").get(runId) ?? undefined;
}

function requireRun(ctx: SqlContext, runId: string): RunRow {
  const row = readRun(ctx, runId);

  if (!row) {
    throw new StoreRejectedError(`Run '${runId}' does not exist. Create the run first.`);
  }

  return row;
}

type OwnerRow = Pick<RunRow, "id" | "owner_token" | "status" | "wake_at">;

export function requireOwner(ctx: SqlContext, runId: string, token: string): OwnerRow {
  // A live log batch needs the fence, even when the run carries a large input.
  const row = ctx.db
    .query<OwnerRow, [string]>("SELECT id,owner_token,status,wake_at FROM runs WHERE id=?")
    .get(runId);

  if (!row) {
    throw new StoreRejectedError(`Run '${runId}' does not exist. Create the run first.`);
  }

  if (row.owner_token !== token) {
    throw new OwnershipError(runId);
  }

  return row;
}

type HeldBy = { host: string | null; pid: number | null; heartbeatAt: string };

function canLoseOwner(status: RunRecord["status"]) {
  return (
    status === "running" ||
    status === "suspended" ||
    status === "pausing" ||
    status === "cancelling"
  );
}

// An owner the policy knows to be live keeps its lease however late its heartbeat, as the daemon
// does across laptop sleep. Any other owner, including a dead daemon whose PID was reused, loses
// it on expiry.
function ownerLost(ctx: SqlContext, owner: HeldBy, now: number): boolean {
  if (owner.host !== null && ctx.owner.isAlive({ host: owner.host, pid: owner.pid })) {
    return false;
  }

  return now >= leaseExpiresAt(owner.heartbeatAt, ctx.leaseMs);
}

export function isStale(ctx: SqlContext, row: RunRow, now: number): boolean {
  if (!canLoseOwner(row.status) || row.owner_token === null || row.heartbeat_at === null) {
    return false;
  }

  return ownerLost(
    ctx,
    { host: row.owner_host, pid: row.owner_pid, heartbeatAt: row.heartbeat_at },
    now,
  );
}

export function isStaleRun(ctx: SqlContext, run: RunRecord, now: number): boolean {
  return canLoseOwner(run.status) && run.owner !== undefined && ownerLost(ctx, run.owner, now);
}

export function emitRun(
  write: SqlWrite,
  runId: string,
  kind: Extract<RuntimeEvent, { entity: "run" }>["kind"],
): void {
  emit(write, { entity: "run", kind, runId, record: rowToRun(requireRun(write, runId)) });
}

export function insertRun(write: SqlWrite, input: RunRecord): void {
  if (readRun(write, input.id)) {
    throw new StoreRejectedError(`Run '${input.id}' already exists. Use a new run ID.`);
  }

  if (input.status === "pausing" && !input.owner) {
    throw new StoreRejectedError(
      "A pausing run requires an owner. Create an unowned run as paused.",
    );
  }

  const run = normalizeRun(input);

  write.db
    .query(
      "INSERT INTO runs(id,slug,revision,workspace,input_json,status,output_json,error,wake_at,created_at,updated_at,owner_token,owner_pid,owner_host,heartbeat_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
    )
    .run(
      run.id,
      run.slug,
      run.revision,
      run.workspace,
      JSON.stringify(run.input),
      run.status,
      run.status === "succeeded" ? JSON.stringify(run.output) : null,
      run.status === "failed" ? run.error : null,
      run.status === "suspended" ? run.wakeAt : null,
      run.createdAt,
      run.updatedAt,
      run.owner?.token ?? null,
      run.owner?.pid ?? null,
      run.owner?.host ?? null,
      run.owner?.heartbeatAt ?? null,
    );
  emitRun(write, run.id, "created");
}

// Releasing an owner leaves interrupted work due unless a pause was requested.
export function releaseOwner(write: SqlWrite, previous: OwnerRow): void {
  write.db.query(RELEASE).run(write.at, write.at, previous.id, previous.owner_token);
  emitRun(write, previous.id, "released");

  if (previous.status === "running") {
    emitRun(write, previous.id, "suspended");
  } else if (previous.status === "pausing") {
    emitRun(write, previous.id, "paused");
  }
}

export function claimRun(write: SqlWrite, runId: string, token: string): RunRecord {
  const previous = requireRun(write, runId);

  if (isStale(write, previous, write.now)) {
    releaseOwner(write, previous);
  }

  const claimed = write.db
    .query(
      // A cancelling run stays cancelling, so its new owner stops the run instead of resuming it.
      "UPDATE runs SET owner_token=?,owner_pid=?,owner_host=?,heartbeat_at=?,updated_at=?,status=CASE status WHEN 'cancelling' THEN 'cancelling' ELSE 'running' END,wake_at=NULL WHERE id=? AND owner_token IS NULL AND status IN ('queued','suspended','running','cancelling')",
    )
    .run(token, write.owner.identity.pid, write.owner.identity.host, write.at, write.at, runId);

  if (claimed.changes !== 1) {
    const row = requireRun(write, runId);

    if (row.owner_token !== null || row.status === "paused" || row.status === "pausing") {
      throw new OwnershipError(runId);
    }

    throw new StoreRejectedError(
      `Run '${runId}' cannot be claimed in status '${row.status}'. Activate a queued or suspended run.`,
    );
  }

  emitRun(write, runId, "claimed");

  return rowToRun(requireRun(write, runId));
}

export function wakeRun(write: SqlWrite, runId: string, at: string): WakeError | undefined {
  const row = readRun(write, runId);

  if (!row) {
    return "not_found";
  }

  // A cancelling run is already due. Resuming it would only report a success that cannot happen.
  if (row.status === "cancelling") {
    return "not_claimable";
  }

  if (row.owner_token !== null) {
    if (!isStale(write, row, write.now)) {
      return "owned_elsewhere";
    }

    releaseOwner(write, row);
  }

  if (isTerminalRun(row.status)) {
    return "not_claimable";
  }

  write.db.query(WAKE).run(utc(at), write.at, runId);
  emitRun(write, runId, "woken");
}

// Record hook results while paused, but leave the run parked until an explicit resume.
export function markWoken(write: SqlWrite, runId: string, at: string): void {
  const changed = write.db
    .query(
      "UPDATE runs SET wake_at=?,updated_at=? WHERE id=? AND status NOT IN ('paused','pausing')",
    )
    .run(utc(at), write.at, runId);

  if (changed.changes === 1) {
    emitRun(write, runId, "woken");
  }
}

export function heartbeatRun(write: SqlWrite, runId: string, token: string): boolean {
  requireRun(write, runId);

  const changed =
    write.db
      .query("UPDATE runs SET heartbeat_at=?,updated_at=? WHERE id=? AND owner_token=?")
      .run(write.at, write.at, runId, token).changes === 1;

  if (changed) {
    emitRun(write, runId, "heartbeat");
  }

  return changed;
}

export function releaseRun(write: SqlWrite, runId: string, token: string): void {
  releaseOwner(write, requireOwner(write, runId, token));
}

export function suspendRun(
  write: SqlWrite,
  runId: string,
  token: string,
  wakeAt: string | null,
): void {
  write.db
    .query(
      "UPDATE runs SET status='suspended',wake_at=?,updated_at=? WHERE id=? AND owner_token=? AND status='running'",
    )
    .run(wakeAt, write.at, runId, token);
  emitRun(write, runId, "suspended");
}

export function finishRun(
  write: SqlWrite,
  runId: string,
  token: string,
  outcome: RunOutcome,
): void {
  write.db
    .query(
      "UPDATE runs SET status=?,output_json=?,error=?,wake_at=NULL,updated_at=? WHERE id=? AND owner_token=? AND status IN ('running','cancelling')",
    )
    .run(
      outcome.status,
      outcome.status === "succeeded" ? JSON.stringify(outcome.output) : null,
      outcome.status === "failed" ? outcome.error : null,
      write.at,
      runId,
      token,
    );
  emitRun(write, runId, "finished");
}

type DueRow = RunRow & { position: number };

// Owned rows are only the claims some daemon holds, so they stay few however long the backlog
// grows. Reading them apart keeps live claims from using up the limit on unowned due work.
export function readDueRuns(ctx: SqlContext, now: string, limit: number): RunRecord[] {
  const unowned = ctx.db
    .query<DueRow, [string, number]>(
      `SELECT rowid AS position,* FROM runs WHERE owner_token IS NULL AND
    (status IN ('queued','running','cancelling') OR (status='suspended' AND wake_at<=?))
    ORDER BY created_at,rowid LIMIT ?`,
    )
    .all(utc(now), limit);

  const stale = ctx.db
    .query<DueRow, []>(
      "SELECT rowid AS position,* FROM runs WHERE owner_token IS NOT NULL AND status IN ('running','suspended','cancelling')",
    )
    .all()
    .filter((row) => isStale(ctx, row, Date.parse(now)));

  return [...unowned, ...stale]
    .sort((a, b) =>
      a.created_at === b.created_at
        ? a.position - b.position
        : a.created_at < b.created_at
          ? -1
          : 1,
    )
    .slice(0, limit)
    .map(rowToRun);
}

export function readNextWakeAt(ctx: SqlContext): string | undefined {
  return (
    ctx.db
      .query<{ wake_at: string | null }, []>(
        "SELECT MIN(wake_at) AS wake_at FROM runs WHERE status='suspended' AND owner_token IS NULL",
      )
      .get()?.wake_at ?? undefined
  );
}

export function readRunningCount(ctx: SqlContext): number {
  return (
    ctx.db
      .query<{ count: number }, []>(
        "SELECT COUNT(*) AS count FROM runs WHERE status IN ('running','pausing','cancelling')",
      )
      .get()?.count ?? 0
  );
}
