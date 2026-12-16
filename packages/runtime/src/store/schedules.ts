import {
  errorMessage,
  nextFire,
  type RunRecord,
  type Schedule,
  type ScheduledWork,
  type ScheduleFailure,
  type Store,
} from "@loopy/core";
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
      VALUES (?,?,?,?,?,?,?,?,COALESCE((SELECT CAST(value AS INTEGER)+1 FROM meta WHERE key='schedule_version_floor'),1),?)
      ON CONFLICT(workspace,slug) DO UPDATE SET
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
  const current = readSchedule(write, { workspace, slug });

  if (!current) {
    throw new StoreRejectedError(
      `Schedule '${slug}' does not exist. Save the schedule before toggling it.`,
    );
  }

  const deadline =
    nextFireAt === undefined && enabled ? nextEnabledFire(current, write.now) : nextFireAt;

  const row = write.db
    .query<ScheduleRow, [number, string | null, string, string]>(
      `UPDATE schedules SET enabled=?,version=version+1,
    next_fire_at=COALESCE(?,next_fire_at) WHERE workspace=? AND slug=? RETURNING *`,
    )
    .get(Number(enabled), deadline === undefined ? null : utc(deadline), workspace, slug);

  if (!row) {
    throw new StoredDataError("Schedule disappeared before commit. Restore storage.");
  }

  emitSchedule(write, row, "saved");

  return rowToSchedule(row);
}

function nextEnabledFire(schedule: ScheduleRow, now: number): string {
  const prefix = `${schedule.slug}@`;

  const lastFire = schedule.last_fire_key?.startsWith(prefix)
    ? Date.parse(schedule.last_fire_key.slice(prefix.length))
    : Number.NaN;

  const after = Number.isFinite(lastFire) ? Math.max(now, lastFire) : now;

  try {
    return nextFire(schedule.cron, new Date(after), schedule.tz).toISOString();
  } catch (error) {
    throw new StoredDataError(`Cannot enable schedule '${schedule.slug}'. ${errorMessage(error)}`);
  }
}

export function deleteSchedule(write: SqlWrite, key: ScheduleKey): void {
  const row = readSchedule(write, key);

  if (!row) {
    return;
  }

  // Remember retired versions so an in-flight lookup cannot mutate a recreated schedule.
  write.db
    .query(
      `INSERT INTO meta(key,value) VALUES ('schedule_version_floor',?) ON CONFLICT(key) DO UPDATE SET
     value=MAX(CAST(meta.value AS INTEGER),CAST(excluded.value AS INTEGER))`,
    )
    .run(row.version);

  write.db
    .query("DELETE FROM schedule_failures WHERE workspace=? AND slug=?")
    .run(key.workspace, key.slug);

  write.db.query("DELETE FROM schedules WHERE workspace=? AND slug=?").run(key.workspace, key.slug);
  emit(write, {
    entity: "schedule",
    kind: "deleted",
    runId: null,
    record: { workspace: row.workspace, slug: row.slug },
  });
}

type ObservedSlot = Parameters<Store["skipSchedule"]>[0]["schedule"];

function matchesSlot(row: ScheduleRow, schedule: ObservedSlot): boolean {
  return (
    row.version === schedule.version &&
    row.enabled === 1 &&
    row.next_fire_at === utc(schedule.nextFireAt)
  );
}

// The slot read, advance, and optional run insert all take place under the same write lock.
function advanceSchedule(
  write: SqlWrite,
  schedule: ObservedSlot,
  next: string,
  run?: RunRecord,
): "fired" | "skipped" | "stale" {
  const current = readSchedule(write, schedule);

  if (!current) {
    throw new StoreRejectedError(
      `Schedule '${schedule.slug}' does not exist. Save the schedule before advancing it.`,
    );
  }

  if (!matchesSlot(current, schedule)) {
    return "stale";
  }

  const key = `${schedule.slug}@${current.next_fire_at}`;
  // Older rows and callers with an explicit deadline can revisit the last fired slot.
  const firing = run !== undefined && current.last_fire_key !== key;

  const row = write.db
    .query<ScheduleRow, [string | null, string, string, string]>(
      `UPDATE schedules SET last_fire_key=COALESCE(?,last_fire_key),next_fire_at=? WHERE workspace=? AND slug=? RETURNING *`,
    )
    .get(firing ? key : null, utc(next), schedule.workspace, schedule.slug);

  if (!row) {
    throw new StoredDataError("Schedule disappeared before commit. Restore storage.");
  }

  if (!firing) {
    emitSchedule(write, row, "skipped", readFailure(write, row));

    return "skipped";
  }

  write.db
    .query("DELETE FROM schedule_failures WHERE workspace=? AND slug=?")
    .run(schedule.workspace, schedule.slug);
  insertRun(write, run);
  emitSchedule(write, row, "fired");

  return "fired";
}

export function fireSchedule(
  write: SqlWrite,
  { schedule, next, run }: Parameters<Store["fireSchedule"]>[0],
): boolean {
  return advanceSchedule(write, schedule, next, run) === "fired";
}

export function skipSchedule(
  write: SqlWrite,
  { schedule, next }: Parameters<Store["skipSchedule"]>[0],
): boolean {
  return advanceSchedule(write, schedule, next) === "skipped";
}

export function failSchedule(
  write: SqlWrite,
  { schedule, error, retryAt }: Parameters<Store["failSchedule"]>[0],
): boolean {
  const { workspace, slug } = schedule;
  const current = readSchedule(write, schedule);

  if (!current || !matchesSlot(current, schedule)) {
    return false;
  }

  let row = current;

  if (retryAt === null) {
    const disabled = write.db
      .query<ScheduleRow, [string, string]>(
        `UPDATE schedules SET enabled=0,version=version+1 WHERE workspace=? AND slug=? RETURNING *`,
      )
      .get(workspace, slug);

    if (!disabled) {
      throw new StoredDataError("Schedule disappeared before commit. Restore storage.");
    }

    row = disabled;
  }

  const normalizedRetryAt = retryAt === null ? null : utc(retryAt);

  write.db
    .query(
      `INSERT INTO schedule_failures(workspace,slug,version,retry_at,error)
    VALUES (?,?,?,?,?) ON CONFLICT(workspace,slug) DO UPDATE SET
    version=excluded.version,retry_at=excluded.retry_at,error=excluded.error`,
    )
    .run(workspace, slug, row.version, normalizedRetryAt, error);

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
