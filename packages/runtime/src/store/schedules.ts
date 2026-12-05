import type { Schedule, ScheduledWork, ScheduleFailure, Store } from "@loopy/core";
import type { SqlContext, SqlWrite } from "./context";
import { emit } from "./events";
import { StoredDataError, StoreRejectedError } from "./operation";
import { rowToSchedule, type ScheduleRow } from "./rows";
import { insertRun } from "./runs";
import { utc } from "./timestamps";

type ScheduleKey = Pick<Schedule, "workspace" | "slug">;

// Failures recorded for an older version describe a schedule that has since been saved again.
const CURRENT_FAILURE = "f.workspace=s.workspace AND f.slug=s.slug AND f.version=s.version";

function readSchedule(ctx: SqlContext, { workspace, slug }: ScheduleKey) {
  return (
    ctx.db
      .query<ScheduleRow, [string, string]>("SELECT * FROM schedules WHERE workspace=? AND slug=?")
      .get(workspace, slug) ?? undefined
  );
}

function readFailure(ctx: SqlContext, row: ScheduleRow) {
  return (
    ctx.db
      .query<{ error: string; retryAt: string | null }, [string, string, number]>(
        `SELECT error,retry_at AS retryAt FROM schedule_failures
        WHERE workspace=? AND slug=? AND version=?`,
      )
      .get(row.workspace, row.slug, row.version) ?? null
  );
}

function emitSchedule(
  write: SqlWrite,
  row: ScheduleRow,
  kind: "saved" | "fired" | "skipped" | "failed",
  failure: { error: string; retryAt: string | null } | null = null,
): void {
  emit(write, {
    entity: "schedule",
    kind,
    runId: null,
    record: { ...rowToSchedule(row), failure },
  });
}

export function readSchedules(ctx: SqlContext): Schedule[] {
  return ctx.db
    .query<ScheduleRow, []>("SELECT * FROM schedules ORDER BY rowid")
    .all()
    .map(rowToSchedule);
}

export function readDueSchedules(ctx: SqlContext, now: string, limit: number): ScheduledWork[] {
  return ctx.db
    .query<ScheduleRow, [string, string, number]>(
      `SELECT s.* FROM schedules s LEFT JOIN schedule_failures f ON ${CURRENT_FAILURE}
      WHERE s.enabled=1 AND s.next_fire_at<=? AND (f.retry_at IS NULL OR f.retry_at<=?)
      ORDER BY s.next_fire_at,s.workspace,s.slug LIMIT ?`,
    )
    .all(utc(now), utc(now), limit)
    .map((row) => {
      const schedule: ScheduledWork = rowToSchedule(row);

      if (row.definition_source !== null) {
        schedule.definitionSource = row.definition_source;
      }

      return schedule;
    });
}

export function readNextScheduleAt(ctx: SqlContext): string | undefined {
  return (
    ctx.db
      .query<{ at: string | null }, []>(
        `SELECT MIN(MAX(s.next_fire_at,COALESCE(f.retry_at,s.next_fire_at))) AS at
        FROM schedules s LEFT JOIN schedule_failures f ON ${CURRENT_FAILURE} WHERE s.enabled=1`,
      )
      .get()?.at ?? undefined
  );
}

export function readScheduleFailures(ctx: SqlContext, limit: number): ScheduleFailure[] {
  return ctx.db
    .query<ScheduleFailure, [number]>(
      `SELECT f.workspace,f.slug,f.error,f.retry_at AS retryAt FROM schedule_failures f
      JOIN schedules s ON ${CURRENT_FAILURE} ORDER BY f.workspace,f.slug LIMIT ?`,
    )
    .all(limit);
}

export function putSchedule(
  write: SqlWrite,
  schedule: Parameters<Store["putSchedule"]>[0],
): Schedule {
  const row = write.db
    .query<
      ScheduleRow,
      [string, string, string, string, string, number, string | null, string, string | null]
    >(
      `INSERT INTO schedules
      (workspace,slug,cron,tz,input_json,enabled,last_fire_key,next_fire_at,version,definition_source)
      VALUES (?,?,?,?,?,?,?,?,1,?) ON CONFLICT(workspace,slug) DO UPDATE SET
    cron=excluded.cron,tz=excluded.tz,input_json=excluded.input_json,enabled=excluded.enabled,
    definition_source=excluded.definition_source,
    last_fire_key=excluded.last_fire_key,next_fire_at=excluded.next_fire_at,version=schedules.version+1 RETURNING *`,
    )
    .get(
      schedule.workspace,
      schedule.slug,
      schedule.cron,
      schedule.tz,
      JSON.stringify(schedule.input),
      Number(schedule.enabled),
      schedule.lastFireKey ?? null,
      utc(schedule.nextFireAt),
      schedule.definitionSource ?? null,
    );

  if (!row) {
    throw new StoredDataError("Schedule was not saved. Restore storage.");
  }

  emitSchedule(write, row, "saved");

  return rowToSchedule(row);
}

export function setScheduleEnabled(
  write: SqlWrite,
  { workspace, slug, enabled, nextFireAt }: Parameters<Store["setScheduleEnabled"]>[0],
): Schedule {
  const row = write.db
    .query<ScheduleRow, [number, string | null, string, string]>(
      `UPDATE schedules SET enabled=?,version=version+1,
    next_fire_at=COALESCE(?,next_fire_at) WHERE workspace=? AND slug=? RETURNING *`,
    )
    .get(Number(enabled), nextFireAt === undefined ? null : utc(nextFireAt), workspace, slug);

  if (!row) {
    throw new StoreRejectedError(
      `Schedule '${slug}' does not exist. Save the schedule before toggling it.`,
    );
  }

  emitSchedule(write, row, "saved");

  return rowToSchedule(row);
}

export function deleteSchedule(write: SqlWrite, key: ScheduleKey): void {
  const row = readSchedule(write, key);

  write.db
    .query("DELETE FROM schedule_failures WHERE workspace=? AND slug=?")
    .run(key.workspace, key.slug);

  if (
    write.db
      .query("DELETE FROM schedules WHERE workspace=? AND slug=?")
      .run(key.workspace, key.slug).changes &&
    row
  ) {
    emit(write, {
      entity: "schedule",
      kind: "deleted",
      runId: null,
      record: { workspace: row.workspace, slug: row.slug },
    });
  }
}

type ObservedSlot = Parameters<Store["skipSchedule"]>[0]["schedule"];

function fireKey(schedule: ObservedSlot): string {
  return `${schedule.slug}@${utc(schedule.nextFireAt)}`;
}

// The slot fence lets one host advance a schedule once per observed slot. Only a fire records its key.
function advanceSchedule(
  write: SqlWrite,
  schedule: ObservedSlot,
  next: string,
  recordedKey: string | null,
): ScheduleRow | undefined {
  if (!readSchedule(write, schedule)) {
    throw new StoreRejectedError(
      `Schedule '${schedule.slug}' does not exist. Save the schedule before advancing it.`,
    );
  }

  return (
    write.db
      .query<ScheduleRow, [string | null, string, string, string, number, string, string]>(
        `UPDATE schedules SET last_fire_key=COALESCE(?,last_fire_key),next_fire_at=? WHERE workspace=?
    AND slug=? AND version=? AND enabled=1 AND next_fire_at=? AND (last_fire_key IS NULL OR last_fire_key<>?) RETURNING *`,
      )
      .get(
        recordedKey,
        utc(next),
        schedule.workspace,
        schedule.slug,
        schedule.version,
        utc(schedule.nextFireAt),
        fireKey(schedule),
      ) ?? undefined
  );
}

export function fireSchedule(
  write: SqlWrite,
  { schedule, next, run }: Parameters<Store["fireSchedule"]>[0],
): boolean {
  const row = advanceSchedule(write, schedule, next, fireKey(schedule));

  if (!row) {
    return false;
  }

  write.db
    .query("DELETE FROM schedule_failures WHERE workspace=? AND slug=?")
    .run(schedule.workspace, schedule.slug);
  insertRun(write, run);
  emitSchedule(write, row, "fired");

  return true;
}

export function skipSchedule(
  write: SqlWrite,
  { schedule, next }: Parameters<Store["skipSchedule"]>[0],
): boolean {
  const row = advanceSchedule(write, schedule, next, null);

  if (!row) {
    return false;
  }

  emitSchedule(write, row, "skipped", readFailure(write, row));

  return true;
}

export function failSchedule(
  write: SqlWrite,
  { schedule, error, retryAt }: Parameters<Store["failSchedule"]>[0],
): boolean {
  const { workspace, slug } = schedule;
  let version = schedule.version;
  let disabled: ScheduleRow | undefined;

  if (retryAt === null) {
    disabled =
      write.db
        .query<ScheduleRow, [string, string, number]>(
          `UPDATE schedules SET enabled=0,version=version+1
      WHERE workspace=? AND slug=? AND version=? AND enabled=1 RETURNING *`,
        )
        .get(workspace, slug, version) ?? undefined;

    if (!disabled) {
      return false;
    }

    version = disabled.version;
  }

  const normalizedRetryAt = retryAt === null ? null : utc(retryAt);

  const recorded = write.db
    .query(
      `INSERT INTO schedule_failures(workspace,slug,version,retry_at,error)
    SELECT workspace,slug,version,?,? FROM schedules WHERE workspace=? AND slug=? AND version=?
    ON CONFLICT(workspace,slug) DO UPDATE SET
    version=excluded.version,retry_at=excluded.retry_at,error=excluded.error`,
    )
    .run(normalizedRetryAt, error, workspace, slug, version);

  if (recorded.changes === 0) {
    return false;
  }

  const row = disabled ?? readSchedule(write, schedule);

  if (!row) {
    throw new StoredDataError("Schedule disappeared before commit. Restore storage.");
  }

  emitSchedule(write, row, "failed", { error, retryAt: normalizedRetryAt });

  return true;
}

export function readScheduleOverview(ctx: SqlContext) {
  return {
    workspaces: ctx.db
      .query<{ workspace: string }, []>(
        "SELECT DISTINCT workspace FROM schedules ORDER BY workspace",
      )
      .all()
      .map((row) => row.workspace),
    active:
      ctx.db
        .query<{ count: number }, []>("SELECT COUNT(*) AS count FROM schedules WHERE enabled=1")
        .get()?.count ?? 0,
    next: ctx.db
      .query<Pick<Schedule, "workspace" | "slug" | "cron" | "tz" | "nextFireAt">, []>(
        `SELECT workspace,slug,cron,tz,next_fire_at AS nextFireAt FROM schedules
           WHERE enabled=1 ORDER BY next_fire_at,workspace,slug LIMIT 10`,
      )
      .all(),
  };
}
