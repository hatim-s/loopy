import {
  isTerminalRun,
  OwnershipError,
  type RunOutcome,
  type RunRecord,
  type RuntimeEvent,
  type WakeError,
} from "@loopy/core";
import type { SqlContext, SqlWrite } from "./context";
import type { SqlValue } from "./driver";
import { emit } from "./events";
import { StoreRejectedError } from "./operation";
import { leaseExpiresAt } from "./owner-policy";
import { type PreviewRunRow, previewRun, type RunRow, rowToRun, runPreviewColumns } from "./rows";
import { utc } from "./timestamps";

const RELEASE = `UPDATE runs SET wake_at=CASE status WHEN 'running' THEN ? WHEN 'pausing' THEN NULL ELSE wake_at END,
  status=CASE status WHEN 'running' THEN 'suspended' WHEN 'pausing' THEN 'paused' ELSE status END,
  owner_token=NULL,owner_pid=NULL,owner_host=NULL,heartbeat_at=NULL,updated_at=? WHERE owner_token=? AND id=?`;

const WAKE = `UPDATE runs SET status=CASE status WHEN 'paused' THEN 'suspended' ELSE status END,
  wake_at=?,updated_at=? WHERE id=?`;

export const LEASE_COLUMNS = "id,status,wake_at,owner_token,owner_pid,owner_host,heartbeat_at";

export type LeaseRow = Pick<
  RunRow,
  "id" | "status" | "wake_at" | "owner_token" | "owner_pid" | "owner_host" | "heartbeat_at"
>;

export function readRun(ctx: SqlContext, runId: string) {
  const row = ctx.db.query<RunRow, [string]>("SELECT * FROM runs WHERE id=?").get(runId);

  return row ? rowToRun(row) : undefined;
}

export function readRunStatus(ctx: SqlContext, runId: string) {
  return ctx.db
    .query<Pick<RunRow, "status">, [string]>("SELECT status FROM runs WHERE id=?")
    .get(runId)?.status;
}

export function readLease(ctx: SqlContext, runId: string) {
  return ctx.db
    .query<LeaseRow, [string]>(`SELECT ${LEASE_COLUMNS} FROM runs WHERE id=?`)
    .get(runId);
}

function requireLease(ctx: SqlContext, runId: string) {
  const row = readLease(ctx, runId);

  if (!row) {
    throw new StoreRejectedError(`Run '${runId}' does not exist. Create the run first.`);
  }

  return row;
}

export function requireOwner(ctx: SqlContext, runId: string, token: string) {
  const row = requireLease(ctx, runId);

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

export function isStale(ctx: SqlContext, row: LeaseRow, now: number): boolean {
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

const EVENT_COLUMNS = runPreviewColumns("returning");

// The run ID binds last and identifies the row again when appending the event.
export function updateRun(
  write: SqlWrite,
  runId: string,
  kind: Extract<RuntimeEvent, { entity: "run" }>["kind"],
  sql: string,
  ...values: SqlValue[]
) {
  // Claims and raw store subscribers need complete runs. Every HTTP stream uses previews.
  const columns =
    kind === "claimed" || write.listeners.fullRunEvents()
      ? "*,NULL AS input_bytes,NULL AS output_bytes"
      : EVENT_COLUMNS;

  const row = write.db
    .query<PreviewRunRow, SqlValue[]>(`${sql} RETURNING ${columns}`)
    .get(...values, runId);

  if (!row) {
    return undefined;
  }

  const record = previewRun(row);
  emit(write, { entity: "run", kind, runId, record });

  return record;
}

export function insertRun(write: SqlWrite, run: RunRecord): void {
  if (run.status === "pausing" && !run.owner) {
    throw new StoreRejectedError(
      "A pausing run requires an owner. Create an unowned run as paused.",
    );
  }

  const row: RunRow = {
    id: run.id,
    slug: run.slug,
    revision: run.revision,
    workspace: run.workspace,
    input_json: JSON.stringify(run.input),
    status: run.status,
    output_json: run.status === "succeeded" ? JSON.stringify(run.output) : null,
    error: run.status === "failed" ? run.error : null,
    wake_at: run.status === "suspended" && run.wakeAt !== null ? utc(run.wakeAt) : null,
    created_at: utc(run.createdAt),
    updated_at: utc(run.updatedAt),
    owner_token: run.owner?.token ?? null,
    owner_pid: run.owner?.pid ?? null,
    owner_host: run.owner?.host ?? null,
    heartbeat_at: run.owner ? utc(run.owner.heartbeatAt) : null,
  };

  const columns = Object.keys(row);

  const inserted = write.db
    .query(
      `INSERT INTO runs(${columns.join(",")}) VALUES (${columns.map(() => "?").join(",")}) ON CONFLICT(id) DO NOTHING`,
    )
    .run(...Object.values(row));

  if (!inserted.changes) {
    throw new StoreRejectedError(`Run '${run.id}' already exists. Use a new run ID.`);
  }

  emit(write, { entity: "run", kind: "created", runId: run.id, record: rowToRun(row) });
}

// Releasing an owner leaves interrupted work due unless a pause was requested.
export function releaseOwner(write: SqlWrite, previous: LeaseRow): void {
  const record = updateRun(
    write,
    previous.id,
    "released",
    RELEASE,
    write.at,
    write.at,
    previous.owner_token,
  );

  if (record && (previous.status === "running" || previous.status === "pausing")) {
    const kind = previous.status === "running" ? "suspended" : "paused";
    emit(write, { entity: "run", kind, runId: previous.id, record });
  }
}

export function claimRun(write: SqlWrite, runId: string, token: string): RunRecord {
  const previous = requireLease(write, runId);

  if (isStale(write, previous, write.now)) {
    releaseOwner(write, previous);
  }

  // A cancelling run stays cancelling, so its new owner stops the run instead of resuming it.
  const claimed = updateRun(
    write,
    runId,
    "claimed",
    "UPDATE runs SET owner_token=?,owner_pid=?,owner_host=?,heartbeat_at=?,updated_at=?,status=CASE status WHEN 'cancelling' THEN 'cancelling' ELSE 'running' END,wake_at=NULL WHERE id=? AND owner_token IS NULL AND status IN ('queued','suspended','running','cancelling')",
    token,
    write.owner.identity.pid,
    write.owner.identity.host,
    write.at,
    write.at,
  );

  if (claimed) {
    return claimed;
  }

  if (
    previous.owner_token !== null ||
    previous.status === "paused" ||
    previous.status === "pausing"
  ) {
    throw new OwnershipError(runId);
  }

  throw new StoreRejectedError(
    `Run '${runId}' cannot be claimed in status '${previous.status}'. Activate a queued or suspended run.`,
  );
}

export function wakeRun(write: SqlWrite, runId: string, at: string): WakeError | undefined {
  const row = readLease(write, runId);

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

  updateRun(write, runId, "woken", WAKE, utc(at), write.at);

  return undefined;
}

// Record hook results while paused, but leave the run parked until an explicit resume.
export function markWoken(write: SqlWrite, runId: string, at: string): void {
  updateRun(
    write,
    runId,
    "woken",
    "UPDATE runs SET wake_at=?,updated_at=? WHERE id=? AND status NOT IN ('paused','pausing')",
    utc(at),
    write.at,
  );
}

export function heartbeatRun(write: SqlWrite, runId: string, token: string): boolean {
  const changed = updateRun(
    write,
    runId,
    "heartbeat",
    "UPDATE runs SET heartbeat_at=?,updated_at=? WHERE owner_token=? AND id=?",
    write.at,
    write.at,
    token,
  );

  if (!changed) {
    requireLease(write, runId);
  }

  return Boolean(changed);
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
  updateRun(
    write,
    runId,
    "suspended",
    "UPDATE runs SET status='suspended',wake_at=?,updated_at=? WHERE owner_token=? AND id=? AND status='running'",
    wakeAt,
    write.at,
    token,
  );
}

export function finishRun(
  write: SqlWrite,
  runId: string,
  token: string,
  outcome: RunOutcome,
): void {
  updateRun(
    write,
    runId,
    "finished",
    "UPDATE runs SET status=?,output_json=?,error=?,wake_at=NULL,updated_at=? WHERE owner_token=? AND id=? AND status IN ('running','cancelling')",
    outcome.status,
    outcome.status === "succeeded" ? JSON.stringify(outcome.output) : null,
    outcome.status === "failed" ? outcome.error : null,
    write.at,
    token,
  );
}

// Check liveness without fetching every active run's input. Only the earliest due runs need it.
export function readDueRuns(ctx: SqlContext, now: string, limit: number): RunRecord[] {
  const nowMs = Date.parse(now);

  const stale = ctx.db
    .query<LeaseRow, [string]>(
      `SELECT ${LEASE_COLUMNS} FROM runs WHERE owner_token IS NOT NULL
       AND status IN ('running','suspended','cancelling') AND heartbeat_at<?`,
    )
    .all(utc(nowMs - ctx.leaseMs))
    .filter((row) => isStale(ctx, row, nowMs))
    .map((row) => row.id);

  return ctx.db
    .query<RunRow, [string, string, number]>(
      `SELECT * FROM runs WHERE (owner_token IS NULL AND
       (status IN ('queued','running','cancelling') OR (status='suspended' AND wake_at<=?)))
       OR id IN (SELECT value FROM json_each(?))
       ORDER BY created_at,rowid LIMIT ?`,
    )
    .all(utc(nowMs), JSON.stringify(stale), limit)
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
